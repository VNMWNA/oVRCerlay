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

  // MARK: - Face (外カメ / 非TrueDepth 向け: 76点ランドマークからの連続 6DoF & 表情推定)

  private func centroid(_ pts: [CGPoint]) -> CGPoint {
    guard !pts.isEmpty else { return .zero }
    var sx = 0.0
    var sy = 0.0
    for p in pts {
      sx += Double(p.x)
      sy += Double(p.y)
    }
    let n = Double(pts.count)
    return CGPoint(x: sx / n, y: sy / n)
  }

  private func faceFrom(_ obs: VNFaceObservation, aspect: Double) -> FacePayload? {
    let box = obs.boundingBox
    guard box.width > 0.04, box.height > 0.04, let lm = obs.landmarks else { return nil }

    // バウンディングボックス内座標 → 等方的な画像座標 (歪みなし・ボックス微振動の影響を排除)
    let toImg = { (p: CGPoint) -> CGPoint in
      let ix = Double(box.origin.x) + Double(p.x) * Double(box.width)
      let iy = Double(box.origin.y) + Double(p.y) * Double(box.height)
      return CGPoint(x: ix * aspect, y: iy)
    }

    let eye1Img = lm.leftEye?.normalizedPoints.map(toImg) ?? []
    let eye2Img = lm.rightEye?.normalizedPoints.map(toImg) ?? []
    guard eye1Img.count >= 4, eye2Img.count >= 4 else { return nil }

    let c1 = centroid(eye1Img)
    let c2 = centroid(eye2Img)
    // 非ミラー画像では x 大 = 本人の左目
    let eye1IsAnatomicLeft = c1.x >= c2.x
    let leftEyeImg = eye1IsAnatomicLeft ? eye1Img : eye2Img
    let rightEyeImg = eye1IsAnatomicLeft ? eye2Img : eye1Img
    let leftEyeCenter = eye1IsAnatomicLeft ? c1 : c2
    let rightEyeCenter = eye1IsAnatomicLeft ? c2 : c1

    let pupil1Img = lm.leftPupil?.normalizedPoints.first.map(toImg)
    let pupil2Img = lm.rightPupil?.normalizedPoints.first.map(toImg)
    let leftPupilImg = eye1IsAnatomicLeft ? pupil1Img : pupil2Img
    let rightPupilImg = eye1IsAnatomicLeft ? pupil2Img : pupil1Img

    let brow1Img = lm.leftEyebrow?.normalizedPoints.map(toImg) ?? []
    let brow2Img = lm.rightEyebrow?.normalizedPoints.map(toImg) ?? []
    let leftBrowImg = eye1IsAnatomicLeft ? brow1Img : brow2Img
    let rightBrowImg = eye1IsAnatomicLeft ? brow2Img : brow1Img

    // 1. 両目ベクトルから連続 roll を直接算出 (VNFaceObservation の離散化を避ける)
    let eyeDx = Double(leftEyeCenter.x - rightEyeCenter.x)
    let eyeDy = Double(leftEyeCenter.y - rightEyeCenter.y)
    let eyeDist = hypot(eyeDx, eyeDy)
    guard eyeDist > 0.015 else { return nil }
    let roll = atan2(eyeDy, eyeDx)
    let eyeMid = CGPoint(x: (leftEyeCenter.x + rightEyeCenter.x) * 0.5, y: (leftEyeCenter.y + rightEyeCenter.y) * 0.5)

    // 2. 全ランドマークを「両目中心原点・ロール補正済み・両目距離 = 1.0」の頭部ローカル座標へ変換
    let cosR = cos(-roll)
    let sinR = sin(-roll)
    let toLocal = { (p: CGPoint) -> CGPoint in
      let dx = Double(p.x - eyeMid.x) / eyeDist
      let dy = Double(p.y - eyeMid.y) / eyeDist
      return CGPoint(x: dx * cosR - dy * sinR, y: dx * sinR + dy * cosR)
    }

    let leftEye = leftEyeImg.map(toLocal)
    let rightEye = rightEyeImg.map(toLocal)
    let leftPupil = leftPupilImg.map(toLocal)
    let rightPupil = rightPupilImg.map(toLocal)
    let leftBrow = leftBrowImg.map(toLocal)
    let rightBrow = rightBrowImg.map(toLocal)
    let noseCrest = (lm.noseCrest?.normalizedPoints.map(toImg) ?? []).map(toLocal)
    let noseAll = (lm.nose?.normalizedPoints.map(toImg) ?? []).map(toLocal)
    let outerLips = (lm.outerLips?.normalizedPoints.map(toImg) ?? []).map(toLocal)
    let innerLips = (lm.innerLips?.normalizedPoints.map(toImg) ?? []).map(toLocal)

    // 鼻の基準点: noseCrest 末尾 (鼻先) と nose 重心をブレンド (インデックス跳ねや輪郭欠けの影響を受けない)
    let noseCrestTip = noseCrest.last
    let noseBase = noseAll.isEmpty ? nil : centroid(noseAll)
    let noseTip: CGPoint
    if let tip = noseCrestTip, let base = noseBase {
      noseTip = CGPoint(x: (tip.x + base.x) * 0.5, y: (tip.y + base.y) * 0.5)
    } else {
      noseTip = noseCrestTip ?? noseBase ?? CGPoint(x: 0, y: -0.52)
    }

    // 3. 連続 yaw: 両目中心から前方距離 d にある鼻は、投影上 noseTip.x = d * tan(yaw) となる。
    //    faceContour を使わないことで斜め顔時のテンプレート切替による跳ねをなくし、左右対称に動くようにする。
    let yaw = TrackingMath.clamp(atan(Double(noseTip.x) / 0.56), min: -1.0, max: 1.0)
    // 横向き (yaw) で eyeDist が cos(yaw) 倍に縮むため、ローカル座標の縦成分は cos(yaw) を掛けて元に戻す
    let cosYaw = max(0.55, cos(yaw))

    // 4. 連続 pitch: 顎・口の動きと完全に独立した「両目→鼻先」の剛体距離だけで算出する
    let rigidEyeToNose = -Double(noseTip.y) * cosYaw
    let pitch = TrackingMath.clamp((rigidEyeToNose - 0.52) * 1.9, min: -0.75, max: 0.75)

    // 5. 安定した 3D 位置 (cm): 両目距離 (約 6.3cm) に yaw の見かけ短縮を補正
    let effectiveEyeDist = eyeDist / cosYaw
    let zCm = TrackingMath.clamp(-6.3 / max(0.03, effectiveEyeDist), min: -160, max: -18)
    let xCm = (Double(eyeMid.x) - 0.5 * aspect) * abs(zCm) * 0.85
    let yCm = (Double(eyeMid.y) - 0.5) * abs(zCm) * 0.85

    // 6. ロール補正済み 6 点 EAR まばたき & 瞳孔視線
    let eyeMetrics = { (pts: [CGPoint], pupil: CGPoint?) -> (blink: Double, lookX: Double, lookY: Double, topY: Double, centerY: Double, width: Double) in
      let xs = pts.map { Double($0.x) }
      let ys = pts.map { Double($0.y) }
      let minX = xs.min()!, maxX = xs.max()!
      let minY = ys.min()!, maxY = ys.max()!
      let w = max(0.08, maxX - minX)
      let midX = (minX + maxX) * 0.5
      let midY = (minY + maxY) * 0.5

      // 中央 60% の上まぶた平均 y と下まぶた平均 y の差 = 回転に強い眼裂高 (yaw 短縮も補正)
      let innerPts = pts.filter { abs(Double($0.x) - midX) <= w * 0.35 }
      let upperYs = innerPts.filter { Double($0.y) >= midY }.map { Double($0.y) }
      let lowerYs = innerPts.filter { Double($0.y) < midY }.map { Double($0.y) }
      let hRaw: Double
      if !upperYs.isEmpty, !lowerYs.isEmpty {
        let up = upperYs.reduce(0, +) / Double(upperYs.count)
        let lo = lowerYs.reduce(0, +) / Double(lowerYs.count)
        hRaw = max(0, up - lo)
      } else {
        hRaw = max(0, maxY - minY)
      }
      let h = hRaw * cosYaw
      // うなずき時に目が細く見える分を軽く補正
      let ear = (h / w) + max(0, pitch) * 0.05
      let blink = TrackingMath.clamp((0.28 - ear) / 0.16)

      var lookX = 0.0
      var lookY = 0.0
      if let p = pupil {
        lookX = TrackingMath.clamp((Double(p.x) - midX) / (w * 0.24), min: -1, max: 1)
        lookY = TrackingMath.clamp(((Double(p.y) - midY) * cosYaw) / (w * 0.15), min: -1, max: 1)
      }
      return (blink, lookX, lookY, maxY, midY, w)
    }

    let lEye = eyeMetrics(leftEye, leftPupil)
    let rEye = eyeMetrics(rightEye, rightPupil)

    var shapes: [String: Double] = [:]
    shapes["eyeBlinkLeft"] = TrackingMath.round3(lEye.blink)
    shapes["eyeBlinkRight"] = TrackingMath.round3(rEye.blink)

    shapes["eyeLookOutLeft"] = TrackingMath.round3(max(0, lEye.lookX))
    shapes["eyeLookInLeft"] = TrackingMath.round3(max(0, -lEye.lookX))
    shapes["eyeLookInRight"] = TrackingMath.round3(max(0, rEye.lookX))
    shapes["eyeLookOutRight"] = TrackingMath.round3(max(0, -rEye.lookX))
    shapes["eyeLookUpLeft"] = TrackingMath.round3(max(0, lEye.lookY))
    shapes["eyeLookDownLeft"] = TrackingMath.round3(max(0, -lEye.lookY))
    shapes["eyeLookUpRight"] = TrackingMath.round3(max(0, rEye.lookY))
    shapes["eyeLookDownRight"] = TrackingMath.round3(max(0, -rEye.lookY))

    // 7. 眉 (yaw 短縮を補正した両目距離正規化)
    let browLift = { (brow: [CGPoint], eyeCenterY: Double) -> Double in
      guard !brow.isEmpty else { return 0 }
      let avgY = brow.reduce(0.0) { $0 + Double($1.y) } / Double(brow.count)
      let dy = (avgY - eyeCenterY) * cosYaw
      return TrackingMath.clamp((dy - 0.18) / 0.22)
    }
    let lBrow = browLift(leftBrow, lEye.centerY)
    let rBrow = browLift(rightBrow, rEye.centerY)
    shapes["browInnerUp"] = TrackingMath.round3((lBrow + rBrow) * 0.5)
    shapes["browOuterUpLeft"] = TrackingMath.round3(lBrow)
    shapes["browOuterUpRight"] = TrackingMath.round3(rBrow)
    shapes["browDownLeft"] = TrackingMath.round3(TrackingMath.clamp((0.25 - lBrow) * 2))
    shapes["browDownRight"] = TrackingMath.round3(TrackingMath.clamp((0.25 - rBrow) * 2))

    // 8. 口 (縦方向は cosYaw で補正し、横を向いても口が勝手に開かないようにする)
    if outerLips.count >= 4 {
      let ox = outerLips.map { Double($0.x) }
      let oy = outerLips.map { Double($0.y) }
      let outerW = max(0.1, ox.max()! - ox.min()!)
      let outerH = max(0, oy.max()! - oy.min()!) * cosYaw
      let innerH: Double = innerLips.count >= 4
        ? max(0, innerLips.map { Double($0.y) }.max()! - innerLips.map { Double($0.y) }.min()!) * cosYaw
        : max(0, outerH - 0.12)
      let jawOpen = TrackingMath.clamp((innerH - 0.055) / 0.28)
      let pucker = TrackingMath.clamp((0.72 - outerW) / 0.22)
      let wide = TrackingMath.clamp((outerW - 0.80) / 0.24)
      shapes["jawOpen"] = TrackingMath.round3(jawOpen)
      shapes["mouthFunnel"] = TrackingMath.round3(pucker * jawOpen)
      shapes["mouthPucker"] = TrackingMath.round3(pucker * (1 - jawOpen * 0.5))
      shapes["mouthStretchLeft"] = TrackingMath.round3(wide)
      shapes["mouthStretchRight"] = TrackingMath.round3(wide)
      shapes["mouthSmileLeft"] = TrackingMath.round3(wide * 0.7)
      shapes["mouthSmileRight"] = TrackingMath.round3(wide * 0.7)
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
