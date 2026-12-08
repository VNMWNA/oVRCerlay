import CoreVideo
import Foundation
import ImageIO
import Vision

/// Apple Vision (Neural Engine) で肩・腕・両手 21 点を認識し、
/// oVRCerlay のアバター座標系 (x=本人の左, y=上, z=手前) へ変換する。
final class VisionPoseEstimator {
  struct Output: Sendable {
    let body: BodyPayload?
    let leftHand: HandPayload?
    let rightHand: HandPayload?
  }

  private let bodyRequest = VNDetectHumanBodyPoseRequest()
  private let handRequest: VNDetectHumanHandPoseRequest = {
    let req = VNDetectHumanHandPoseRequest()
    req.maximumHandCount = 2
    return req
  }()

  /// MediaPipe Hands 0..20 と完全一致する Apple Vision の 21 関節順序
  private static let handJointOrder: [VNHumanHandPoseObservation.JointName] = [
    .wrist,
    .thumbCMC, .thumbMP, .thumbIP, .thumbTip,
    .indexMCP, .indexPIP, .indexDIP, .indexTip,
    .middleMCP, .middlePIP, .middleDIP, .middleTip,
    .ringMCP, .ringPIP, .ringDIP, .ringTip,
    .littleMCP, .littlePIP, .littleDIP, .littleTip
  ]

  func estimate(
    pixelBuffer: CVPixelBuffer,
    orientation: CGImagePropertyOrientation,
    detectPose: Bool,
    detectHands: Bool
  ) -> Output {
    guard detectPose || detectHands else {
      return Output(body: nil, leftHand: nil, rightHand: nil)
    }

    var requests: [VNRequest] = []
    // 手の追跡時も、腕の向き (肩→肘→手首) のために姿勢推定を併用する
    if detectPose || detectHands {
      requests.append(bodyRequest)
    }
    if detectHands {
      requests.append(handRequest)
    }

    let handler = VNImageRequestHandler(cvPixelBuffer: pixelBuffer, orientation: orientation, options: [:])
    do {
      try handler.perform(requests)
    } catch {
      return Output(body: nil, leftHand: nil, rightHand: nil)
    }

    let rawWidth = Double(CVPixelBufferGetWidth(pixelBuffer))
    let rawHeight = Double(CVPixelBufferGetHeight(pixelBuffer))
    let uprightRotated = orientation == .left || orientation == .right || orientation == .leftMirrored || orientation == .rightMirrored
    let displayWidth = uprightRotated ? rawHeight : rawWidth
    let displayHeight = uprightRotated ? rawWidth : rawHeight
    let aspect = displayHeight > 0 ? displayWidth / displayHeight : 1.0

    let bodyObservation = bodyRequest.results?.first
    let body = detectPose ? bodyFrom(bodyObservation, aspect: aspect) : nil
    let hands: (left: HandPayload?, right: HandPayload?) = detectHands
      ? handsFrom(handRequest.results ?? [], body: bodyObservation, aspect: aspect)
      : (nil, nil)

    return Output(body: body, leftHand: hands.left, rightHand: hands.right)
  }

  private func bodyFrom(_ observation: VNHumanBodyPoseObservation?, aspect: Double) -> BodyPayload? {
    guard let observation,
          let left = try? observation.recognizedPoint(.leftShoulder),
          let right = try? observation.recognizedPoint(.rightShoulder),
          left.confidence >= 0.4,
          right.confidence >= 0.4 else {
      return nil
    }
    let lx = Double(left.location.x)
    let ly = Double(left.location.y)
    let rx = Double(right.location.x)
    let ry = Double(right.location.y)
    let outside = ly < 0 || ly > 1 || ry < 0 || ry > 1 || lx < -0.1 || lx > 1.1 || rx < -0.1 || rx > 1.1
    if outside { return nil }

    // Vision の y は上向き、非ミラー画像では本人の左肩が右側 (+x) に来る
    let dx = (lx - rx) * aspect
    let dy = ly - ry
    if abs(dx) < 0.05 { return nil }
    let roll = atan2(dy, dx)

    // 肩幅に対する中心の左右位置・首との相対位置から穏やかな体のひねりを推定
    var yaw = 0.0
    if let neck = try? observation.recognizedPoint(.neck), neck.confidence >= 0.4 {
      let midX = (lx + rx) * 0.5
      let width = max(0.08, abs(lx - rx))
      yaw = TrackingMath.clamp(((Double(neck.location.x) - midX) / width) * 1.4, min: -0.6, max: 0.6)
    }
    return BodyPayload(roll: TrackingMath.round3(roll), yaw: TrackingMath.round3(yaw))
  }

  private func handsFrom(
    _ observations: [VNHumanHandPoseObservation],
    body: VNHumanBodyPoseObservation?,
    aspect: Double
  ) -> (left: HandPayload?, right: HandPayload?) {
    guard !observations.isEmpty else { return (nil, nil) }

    let leftWrist = body.flatMap { try? $0.recognizedPoint(.leftWrist) }.flatMap { $0.confidence >= 0.25 ? $0 : nil }
    let rightWrist = body.flatMap { try? $0.recognizedPoint(.rightWrist) }.flatMap { $0.confidence >= 0.25 ? $0 : nil }

    var bestLeft: (obs: VNHumanHandPoseObservation, score: Double)?
    var bestRight: (obs: VNHumanHandPoseObservation, score: Double)?

    for obs in observations {
      guard let wrist = try? obs.recognizedPoint(.wrist), wrist.confidence >= 0.3 else { continue }
      let side: String
      let distanceScore: Double

      if let lw = leftWrist, let rw = rightWrist {
        let dl = hypot((Double(wrist.location.x) - Double(lw.location.x)) * aspect, Double(wrist.location.y) - Double(lw.location.y))
        let dr = hypot((Double(wrist.location.x) - Double(rw.location.x)) * aspect, Double(wrist.location.y) - Double(rw.location.y))
        if min(dl, dr) < 0.35 {
          side = dl <= dr ? "left" : "right"
          distanceScore = min(dl, dr)
        } else {
          side = chiralitySide(obs, wristX: Double(wrist.location.x))
          distanceScore = 0.4
        }
      } else {
        side = chiralitySide(obs, wristX: Double(wrist.location.x))
        distanceScore = 0.3
      }

      if side == "left" {
        if bestLeft == nil || distanceScore < bestLeft!.score {
          bestLeft = (obs, distanceScore)
        }
      } else {
        if bestRight == nil || distanceScore < bestRight!.score {
          bestRight = (obs, distanceScore)
        }
      }
    }

    let left = bestLeft.flatMap { buildHandPayload(side: "left", obs: $0.obs, body: body, aspect: aspect) }
    let right = bestRight.flatMap { buildHandPayload(side: "right", obs: $0.obs, body: body, aspect: aspect) }
    return (left, right)
  }

  private func chiralitySide(_ obs: VNHumanHandPoseObservation, wristX: Double) -> String {
    switch obs.chirality {
    case .left: return "left"
    case .right: return "right"
    default: return wristX >= 0.5 ? "left" : "right"
    }
  }

  private func buildHandPayload(
    side: String,
    obs: VNHumanHandPoseObservation,
    body: VNHumanBodyPoseObservation?,
    aspect: Double
  ) -> HandPayload? {
    guard let allPoints = try? obs.recognizedPoints(.all),
          let wristPoint = allPoints[.wrist],
          wristPoint.confidence >= 0.3 else {
      return nil
    }

    var points: [[Double]] = []
    points.reserveCapacity(21)
    let fallbackX = Double(wristPoint.location.x) * aspect
    let fallbackY = Double(wristPoint.location.y)
    for joint in Self.handJointOrder {
      if let p = allPoints[joint], p.confidence >= 0.15 {
        points.append([
          TrackingMath.round3(Double(p.location.x) * aspect),
          TrackingMath.round3(Double(p.location.y)),
          0
        ])
      } else {
        points.append([TrackingMath.round3(fallbackX), TrackingMath.round3(fallbackY), 0])
      }
    }

    let (upper, lower) = armVectors(side: side, wrist: wristPoint.location, body: body, aspect: aspect)
    return HandPayload(points: points, upper: upper, lower: lower)
  }

  /// 肩→肘・肘→手首の 3D 方向ベクトルを計算する。
  /// デスク上の近距離 iPhone で肘や肩が画角外に出た場合も、手首の位置から自然な腕の向きを補完する。
  private func armVectors(
    side: String,
    wrist: CGPoint,
    body: VNHumanBodyPoseObservation?,
    aspect: Double
  ) -> (upper: [Double], lower: [Double]) {
    let sign = side == "left" ? 1.0 : -1.0
    let shoulderJoint: VNHumanBodyPoseObservation.JointName = side == "left" ? .leftShoulder : .rightShoulder
    let elbowJoint: VNHumanBodyPoseObservation.JointName = side == "left" ? .leftElbow : .rightElbow

    let shoulder = body.flatMap { try? $0.recognizedPoint(shoulderJoint) }.flatMap { $0.confidence >= 0.3 ? $0 : nil }
    let elbow = body.flatMap { try? $0.recognizedPoint(elbowJoint) }.flatMap { $0.confidence >= 0.25 ? $0 : nil }

    let wx = Double(wrist.x) * aspect
    let wy = Double(wrist.y)

    if let s = shoulder, let e = elbow {
      let sx = Double(s.location.x) * aspect
      let sy = Double(s.location.y)
      let ex = Double(e.location.x) * aspect
      let ey = Double(e.location.y)
      let upper = [TrackingMath.round3(ex - sx), TrackingMath.round3(ey - sy), 0.12]
      let lower = [TrackingMath.round3(wx - ex), TrackingMath.round3(wy - ey), 0.28]
      return (upper, lower)
    }

    // 肩や肘が見切れているときは、画角下部・肩付近から手首へ向かう自然な前傾アームを合成する
    let estShoulderX = shoulder.map { Double($0.location.x) * aspect } ?? (0.5 + 0.18 * sign) * aspect
    let estShoulderY = shoulder.map { Double($0.location.y) } ?? 0.35
    let estElbowX = estShoulderX + (wx - estShoulderX) * 0.45 + 0.06 * sign
    let estElbowY = min(estShoulderY - 0.18, wy - 0.14)
    let upper = [TrackingMath.round3(estElbowX - estShoulderX), TrackingMath.round3(estElbowY - estShoulderY), 0.14]
    let lower = [TrackingMath.round3(wx - estElbowX), TrackingMath.round3(wy - estElbowY), 0.32]
    return (upper, lower)
  }
}
