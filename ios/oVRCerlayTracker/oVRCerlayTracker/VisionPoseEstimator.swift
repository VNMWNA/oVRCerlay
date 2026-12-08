import CoreVideo
import Foundation
import ImageIO
import Vision

/// Apple Vision (Neural Engine) で顔 (外カメ時)・肩・腕・両手 21 点を認識し、
/// oVRCerlay のアバター座標系 (x=本人の左, y=上, z=手前) へ変換する。
final class VisionPoseEstimator {
  struct Output: Sendable {
    let face: FacePayload?
    let body: BodyPayload?
    let leftHand: HandPayload?
    let rightHand: HandPayload?
  }

  private let faceRequest: VNDetectFaceLandmarksRequest = {
    let req = VNDetectFaceLandmarksRequest()
    req.revision = VNDetectFaceLandmarksRequestRevision3
    return req
  }()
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
    detectFace: Bool = false,
    detectPose: Bool,
    detectHands: Bool
  ) -> Output {
    guard detectFace || detectPose || detectHands else {
      return Output(face: nil, body: nil, leftHand: nil, rightHand: nil)
    }

    var requests: [VNRequest] = []
    if detectFace {
      requests.append(faceRequest)
    }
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
      return Output(face: nil, body: nil, leftHand: nil, rightHand: nil)
    }

    let rawWidth = Double(CVPixelBufferGetWidth(pixelBuffer))
    let rawHeight = Double(CVPixelBufferGetHeight(pixelBuffer))
    let uprightRotated = orientation == .left || orientation == .right || orientation == .leftMirrored || orientation == .rightMirrored
    let displayWidth = uprightRotated ? rawHeight : rawWidth
    let displayHeight = uprightRotated ? rawWidth : rawHeight
    let aspect = displayHeight > 0 ? displayWidth / displayHeight : 1.0

    let face: FacePayload? = detectFace
      ? (faceRequest.results?.max(by: { $0.boundingBox.width * $0.boundingBox.height < $1.boundingBox.width * $1.boundingBox.height })
        .flatMap { faceFrom($0, aspect: aspect) })
      : nil
    let bodyObservation = (detectPose || detectHands) ? bodyRequest.results?.first : nil
    let body = detectPose ? bodyFrom(bodyObservation, aspect: aspect) : nil
    let hands: (left: HandPayload?, right: HandPayload?) = detectHands
      ? handsFrom(handRequest.results ?? [], body: bodyObservation, aspect: aspect)
      : (nil, nil)

    return Output(face: face, body: body, leftHand: hands.left, rightHand: hands.right)
  }

  // MARK: - Face (外カメ / 非TrueDepth 向け Vision 顔認識)

  private func faceFrom(_ obs: VNFaceObservation, aspect: Double) -> FacePayload? {
    let box = obs.boundingBox
    guard box.width > 0.04, box.height > 0.04 else { return nil }

    // VNFaceObservation: yaw+ = 反時計回り (本人の左向き), pitch+ = うなずき下向き, roll+ = 反時計回り (本人の左が上がる)
    let yaw = obs.yaw?.doubleValue ?? 0
    let pitch = obs.pitch?.doubleValue ?? 0
    let roll = obs.roll?.doubleValue ?? 0

    let zCm = -12.0 / max(0.08, Double(box.height))
    let xCm = (Double(box.midX) - 0.5) * aspect * abs(zCm) * 0.9
    let yCm = (Double(box.midY) - 0.5) * abs(zCm) * 0.9

    var shapes: [String: Double] = [:]
    if let lm = obs.landmarks {
      let boxAspect = (Double(box.width) * aspect) / max(1e-4, Double(box.height))
      let toFacePt = { (p: CGPoint) -> CGPoint in
        CGPoint(x: Double(p.x) * boxAspect, y: Double(p.y))
      }

      // 目の左右を画像内 x 座標から自動判別 (非ミラー画像では x 大 = 本人の左目)
      let eye1 = lm.leftEye?.normalizedPoints.map(toFacePt) ?? []
      let eye2 = lm.rightEye?.normalizedPoints.map(toFacePt) ?? []
      let pupil1 = lm.leftPupil?.normalizedPoints.first.map(toFacePt)
      let pupil2 = lm.rightPupil?.normalizedPoints.first.map(toFacePt)
      let brow1 = lm.leftEyebrow?.normalizedPoints.map(toFacePt) ?? []
      let brow2 = lm.rightEyebrow?.normalizedPoints.map(toFacePt) ?? []

      let meanX = { (pts: [CGPoint]) -> Double in
        pts.isEmpty ? 0 : pts.reduce(0.0) { $0 + Double($1.x) } / Double(pts.count)
      }
      let eye1IsAnatomicLeft = meanX(eye1) >= meanX(eye2)
      let leftEyePts = eye1IsAnatomicLeft ? eye1 : eye2
      let rightEyePts = eye1IsAnatomicLeft ? eye2 : eye1
      let leftPupil = eye1IsAnatomicLeft ? pupil1 : pupil2
      let rightPupil = eye1IsAnatomicLeft ? pupil2 : pupil1
      let leftBrowPts = eye1IsAnatomicLeft ? brow1 : brow2
      let rightBrowPts = eye1IsAnatomicLeft ? brow2 : brow1

      let eyeMetrics = { (pts: [CGPoint], pupil: CGPoint?) -> (blink: Double, lookX: Double, lookY: Double, topY: Double, width: Double) in
        guard pts.count >= 4 else { return (0, 0, 0, 0, 0.1) }
        let xs = pts.map { Double($0.x) }
        let ys = pts.map { Double($0.y) }
        let minX = xs.min()!, maxX = xs.max()!
        let minY = ys.min()!, maxY = ys.max()!
        let w = max(1e-4, maxX - minX)
        let h = max(0, maxY - minY)
        let ear = h / w
        let blink = TrackingMath.clamp((0.27 - ear) / 0.16)
        var lookX = 0.0
        var lookY = 0.0
        if let p = pupil {
          let midX = (minX + maxX) * 0.5
          let midY = (minY + maxY) * 0.5
          lookX = TrackingMath.clamp((Double(p.x) - midX) / max(1e-4, w * 0.28), min: -1, max: 1)
          lookY = TrackingMath.clamp((Double(p.y) - midY) / max(1e-4, max(h, w * 0.22) * 0.4), min: -1, max: 1)
        }
        return (blink, lookX, lookY, maxY, w)
      }

      let lEye = eyeMetrics(leftEyePts, leftPupil)
      let rEye = eyeMetrics(rightEyePts, rightPupil)
      shapes["eyeBlinkLeft"] = TrackingMath.round3(lEye.blink)
      shapes["eyeBlinkRight"] = TrackingMath.round3(rEye.blink)

      // lookX > 0 は本人の左方向 (左目は外側 Out、右目は内側 In)
      shapes["eyeLookOutLeft"] = TrackingMath.round3(max(0, lEye.lookX))
      shapes["eyeLookInLeft"] = TrackingMath.round3(max(0, -lEye.lookX))
      shapes["eyeLookInRight"] = TrackingMath.round3(max(0, rEye.lookX))
      shapes["eyeLookOutRight"] = TrackingMath.round3(max(0, -rEye.lookX))
      shapes["eyeLookUpLeft"] = TrackingMath.round3(max(0, lEye.lookY))
      shapes["eyeLookDownLeft"] = TrackingMath.round3(max(0, -lEye.lookY))
      shapes["eyeLookUpRight"] = TrackingMath.round3(max(0, rEye.lookY))
      shapes["eyeLookDownRight"] = TrackingMath.round3(max(0, -rEye.lookY))

      // 眉
      let browLift = { (brow: [CGPoint], eyeTopY: Double, eyeW: Double) -> Double in
        guard !brow.isEmpty else { return 0 }
        let avgY = brow.reduce(0.0) { $0 + Double($1.y) } / Double(brow.count)
        let ratio = (avgY - eyeTopY) / max(0.05, eyeW)
        return TrackingMath.clamp((ratio - 0.35) / 0.45)
      }
      let lBrow = browLift(leftBrowPts, lEye.topY, lEye.width)
      let rBrow = browLift(rightBrowPts, rEye.topY, rEye.width)
      shapes["browInnerUp"] = TrackingMath.round3((lBrow + rBrow) * 0.5)
      shapes["browOuterUpLeft"] = TrackingMath.round3(lBrow)
      shapes["browOuterUpRight"] = TrackingMath.round3(rBrow)
      shapes["browDownLeft"] = TrackingMath.round3(TrackingMath.clamp((0.25 - lBrow) * 2))
      shapes["browDownRight"] = TrackingMath.round3(TrackingMath.clamp((0.25 - rBrow) * 2))

      // 口
      let inner = lm.innerLips?.normalizedPoints.map(toFacePt) ?? []
      let outer = lm.outerLips?.normalizedPoints.map(toFacePt) ?? []
      if outer.count >= 4 {
        let ox = outer.map { Double($0.x) }
        let oy = outer.map { Double($0.y) }
        let outerW = max(1e-4, ox.max()! - ox.min()!)
        let outerH = max(0, oy.max()! - oy.min()!)
        let innerH: Double = inner.count >= 4 ? max(0, inner.map { Double($0.y) }.max()! - inner.map { Double($0.y) }.min()!) : outerH * 0.4
        let jawOpen = TrackingMath.clamp((innerH / outerW - 0.06) / 0.45)
        let widthRatio = outerW / max(0.08, boxAspect)
        let pucker = TrackingMath.clamp((0.36 - widthRatio) / 0.16)
        let wide = TrackingMath.clamp((widthRatio - 0.42) / 0.18)
        shapes["jawOpen"] = TrackingMath.round3(jawOpen)
        shapes["mouthFunnel"] = TrackingMath.round3(pucker * jawOpen)
        shapes["mouthPucker"] = TrackingMath.round3(pucker * (1 - jawOpen * 0.5))
        shapes["mouthStretchLeft"] = TrackingMath.round3(wide)
        shapes["mouthStretchRight"] = TrackingMath.round3(wide)
        shapes["mouthSmileLeft"] = TrackingMath.round3(wide * 0.7)
        shapes["mouthSmileRight"] = TrackingMath.round3(wide * 0.7)
      }
    }

    return FacePayload(
      yaw: TrackingMath.round3(yaw),
      pitch: TrackingMath.round3(pitch),
      roll: TrackingMath.round3(roll),
      position: [TrackingMath.round3(xCm), TrackingMath.round3(yCm), TrackingMath.round3(zCm)],
      shapes: shapes
    )
  }

  // MARK: - Body & Hands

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

    let dx = (lx - rx) * aspect
    let dy = ly - ry
    if abs(dx) < 0.05 { return nil }
    let roll = atan2(dy, dx)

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

    let estShoulderX = shoulder.map { Double($0.location.x) * aspect } ?? (0.5 + 0.18 * sign) * aspect
    let estShoulderY = shoulder.map { Double($0.location.y) } ?? 0.35
    let estElbowX = estShoulderX + (wx - estShoulderX) * 0.45 + 0.06 * sign
    let estElbowY = min(estShoulderY - 0.18, wy - 0.14)
    let upper = [TrackingMath.round3(estElbowX - estShoulderX), TrackingMath.round3(estElbowY - estShoulderY), 0.14]
    let lower = [TrackingMath.round3(wx - estElbowX), TrackingMath.round3(wy - estElbowY), 0.32]
    return (upper, lower)
  }
}
