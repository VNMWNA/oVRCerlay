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

  /// 各指 (index..little) の MCP 開始インデックスと、中指に対する指長比
  private static let fingerChains: [(base: Int, scale: Double)] = [
    (5, 0.95),
    (9, 1.00),
    (13, 0.94),
    (17, 0.78)
  ]
  /// 手のひら長さに対する各指節 (基節・中節・末節) の標準比
  private static let phalanxRatios: [Double] = [0.46, 0.28, 0.22]

  /// 手と手首がこれより離れていたら、その腕の手とはみなさない (画面の高さを 1 とした距離)
  private static let maxGap = 0.42
  /// 直前の位置との近さを、姿勢推定の手首との近さに比べてどれだけ重く見るか。1 以上にすると、一度取り違えたときに戻れなくなる
  private static let stickiness = 0.6
  /// 見失った手の位置を覚えておく時間 (秒)
  private static let memory = 0.4

  /// 直前にそれぞれの腕として使った手の手首。estimate は 1 本のキューから順に呼ばれる
  private var lastLeft: (point: CGPoint, at: TimeInterval)?
  private var lastRight: (point: CGPoint, at: TimeInterval)?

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

    // 3 & 4. 3D 鼻剛体モデル (0, -hNose, dNose) の連立投影から yaw / pitch を 2 回反復で厳密に解く。
    //        スマホを机に置いた見上げ姿勢 (pitch != 0) でも左右感度が狂わず、顎・口の動きにも一切連動しない。
    let hNose = 0.52
    let dNose = 0.56
    let rNose = hypot(hNose, dNose)
    let alphaNose = atan2(hNose, dNose)

    var yaw = TrackingMath.clamp(atan(Double(noseTip.x) / dNose), min: -1.0, max: 1.0)
    var pitch = 0.0
    for _ in 0..<2 {
      let cYaw = max(0.55, cos(yaw))
      let projY = -Double(noseTip.y) * cYaw
      pitch = TrackingMath.clamp(asin(TrackingMath.clamp(projY / rNose, min: -0.99, max: 0.99)) - alphaNose, min: -0.75, max: 0.75)
      let dEff = TrackingMath.clamp(dNose * cos(pitch) - hNose * sin(pitch), min: 0.30, max: 0.80)
      yaw = TrackingMath.clamp(atan(Double(noseTip.x) / dEff), min: -1.0, max: 1.0)
    }
    let cosYaw = max(0.55, cos(yaw))
    let projYFinal = -Double(noseTip.y) * cosYaw
    pitch = TrackingMath.clamp(asin(TrackingMath.clamp(projYFinal / rNose, min: -0.99, max: 0.99)) - alphaNose, min: -0.75, max: 0.75)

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

  // MARK: - Body & Hands (1 対 1 割当 + 指の 3D 奥行き復元 + 2 ボーン解析 IK)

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
    // 非ミラー画像では左肩のほうが x 大。後ろ向きや真横で roll が 180° 反転するのを防ぐ
    if dx < 0.05 { return nil }
    let roll = atan2(dy, dx)

    var yaw = 0.0
    if let neck = try? observation.recognizedPoint(.neck), neck.confidence >= 0.4 {
      let midX = (lx + rx) * 0.5
      let width = max(0.08, lx - rx)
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
    let leftShoulder = body.flatMap { try? $0.recognizedPoint(.leftShoulder) }.flatMap { $0.confidence >= 0.35 ? $0 : nil }
    let rightShoulder = body.flatMap { try? $0.recognizedPoint(.rightShoulder) }.flatMap { $0.confidence >= 0.35 ? $0 : nil }
    let torsoCenterX: Double = (leftShoulder != nil && rightShoulder != nil)
      ? (Double(leftShoulder!.location.x) + Double(rightShoulder!.location.x)) * 0.5
      : 0.5

    struct Candidate {
      let obs: VNHumanHandPoseObservation
      let wrist: CGPoint
    }
    let candidates: [Candidate] = observations.compactMap { obs in
      guard let w = try? obs.recognizedPoint(.wrist), w.confidence >= 0.3 else { return nil }
      return Candidate(obs: obs, wrist: w.location)
    }
    guard !candidates.isEmpty else { return (nil, nil) }

    let dist = { (a: CGPoint, b: CGPoint) -> Double in
      hypot((Double(a.x) - Double(b.x)) * aspect, Double(a.y) - Double(b.y))
    }

    // PC 側の src/renderer/tracker/hand-match.ts と同じ考え方で、どちらの腕の手かを決める。
    // 遠さを頭打ちにするのは、反対の手首から遠いというだけで、誤検出した手が選ばれないようにするため
    let now = ProcessInfo.processInfo.systemUptime
    let previousLeft: CGPoint? = lastLeft.flatMap { now - $0.at <= Self.memory ? $0.point : nil }
    let previousRight: CGPoint? = lastRight.flatMap { now - $0.at <= Self.memory ? $0.point : nil }

    let cost = { (c: Candidate, side: String) -> Double in
      let isLeft = side == "left"
      let ownWrist = isLeft ? leftWrist : rightWrist
      let otherWrist = isLeft ? rightWrist : leftWrist
      let own = ownWrist.map { dist(c.wrist, $0.location) } ?? Double.infinity
      let other = otherWrist.map { dist(c.wrist, $0.location) } ?? Double.infinity
      let previous = isLeft ? previousLeft : previousRight
      let sticky = Self.stickiness * (previous.map { min(Self.maxGap, dist(c.wrist, $0)) } ?? Self.maxGap / 2)
      let guess = self.guessSide(c.obs, wrist: c.wrist, centerX: torsoCenterX, previousLeft: previousLeft, previousRight: previousRight, dist: dist)
      if own < Self.maxGap {
        // 反対の手首が見えないときは、近くにあるだけの反対の手を取り込まないよう、手の左右の判定も見る
        return own + sticky + (otherWrist == nil && guess != side ? Self.maxGap / 4 : 0)
      }
      // 自分の手首が見えているのに遠く、反対の手首には近い手は使わない
      if ownWrist != nil && other < Self.maxGap { return Double.infinity }
      return guess == side ? Self.maxGap / 2 + sticky : Double.infinity
    }
    let leftCosts = candidates.map { cost($0, "left") }
    let rightCosts = candidates.map { cost($0, "right") }

    // 手を使わない組み合わせ (-1) も含めて、合計が最も小さいものを選ぶ
    let unused = Self.maxGap * (1 + Self.stickiness)
    var best = Double.infinity
    var leftIndex = -1
    var rightIndex = -1
    for l in -1..<candidates.count {
      for r in -1..<candidates.count {
        if l >= 0 && l == r { continue }
        let total = (l >= 0 ? leftCosts[l] : unused) + (r >= 0 ? rightCosts[r] : unused)
        if total < best {
          best = total
          leftIndex = l
          rightIndex = r
        }
      }
    }
    let leftObs: VNHumanHandPoseObservation? = leftIndex >= 0 ? candidates[leftIndex].obs : nil
    let rightObs: VNHumanHandPoseObservation? = rightIndex >= 0 ? candidates[rightIndex].obs : nil
    if leftIndex >= 0 { lastLeft = (point: candidates[leftIndex].wrist, at: now) }
    if rightIndex >= 0 { lastRight = (point: candidates[rightIndex].wrist, at: now) }

    let left = leftObs.flatMap { buildHandPayload(side: "left", obs: $0, body: body, aspect: aspect) }
    let right = rightObs.flatMap { buildHandPayload(side: "right", obs: $0, body: body, aspect: aspect) }
    return (left, right)
  }

  /// Vision の左右判定、直前に近かったほう、体の中心からの左右の順に決める
  private func guessSide(
    _ obs: VNHumanHandPoseObservation,
    wrist: CGPoint,
    centerX: Double,
    previousLeft: CGPoint?,
    previousRight: CGPoint?,
    dist: (CGPoint, CGPoint) -> Double
  ) -> String {
    switch obs.chirality {
    case .left: return "left"
    case .right: return "right"
    default: break
    }
    let toLeft = previousLeft.map { min(Self.maxGap, dist(wrist, $0)) } ?? Self.maxGap
    let toRight = previousRight.map { min(Self.maxGap, dist(wrist, $0)) } ?? Self.maxGap
    if toLeft != toRight { return toLeft < toRight ? "left" : "right" }
    return Double(wrist.x) >= centerX ? "left" : "right"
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

    let fallbackX = Double(wristPoint.location.x) * aspect
    let fallbackY = Double(wristPoint.location.y)
    var pts = [(x: Double, y: Double, z: Double)]()
    pts.reserveCapacity(21)
    for joint in Self.handJointOrder {
      if let p = allPoints[joint], p.confidence >= 0.15 {
        pts.append((Double(p.location.x) * aspect, Double(p.location.y), 0.0))
      } else {
        pts.append((fallbackX, fallbackY, 0.0))
      }
    }

    // 手のひらスケールと表裏法線の Z 向きを求め、2D 投影の短縮 (foreshortening) から指の 3D 奥行きを復元する
    let fx = pts[9].x - pts[0].x
    let fy = pts[9].y - pts[0].y
    let ax = pts[5].x - pts[17].x
    let ay = pts[5].y - pts[17].y
    let palmLen = hypot(fx, fy)
    let palmWid = hypot(ax, ay)
    let handScale = max(0.02, max(palmLen, palmWid * 1.15))
    let sideSign = side == "left" ? 1.0 : -1.0
    let cross2d = fx * ay - fy * ax
    // 左手 (sideSign=+1) で手のひらが手前 (+Z) のとき cross2d > 0、右手 (sideSign=-1) では cross2d < 0
    let palmZSign = sideSign * (cross2d >= 0 ? 1.0 : -1.0)

    if palmLen > 0.015 {
      for chain in Self.fingerChains {
        var zAcc = 0.0
        for j in 0..<3 {
          let i0 = chain.base + j
          let i1 = i0 + 1
          let l2d = hypot(pts[i1].x - pts[i0].x, pts[i1].y - pts[i0].y)
          let lRef = handScale * chain.scale * Self.phalanxRatios[j]
          if l2d < lRef * 0.92 {
            let dz = sqrt(max(0.0, lRef * lRef - l2d * l2d)) * 0.85 * palmZSign
            zAcc = TrackingMath.clamp(zAcc + dz, min: -0.9 * handScale, max: 0.9 * handScale)
          }
          pts[i1].z = zAcc
        }
      }
    }

    let points: [[Double]] = pts.map {
      [TrackingMath.round3($0.x), TrackingMath.round3($0.y), TrackingMath.round3($0.z)]
    }
    let (upper, lower) = armVectors(side: side, wrist: wristPoint.location, handScale: handScale, body: body, aspect: aspect)
    return HandPayload(points: points, upper: upper, lower: lower)
  }

  /// 肩幅で正規化した 3D 座標系で 2 ボーン解析 IK を解き、カメラ距離に依存しない自然な上腕・前腕ベクトルを返す
  private func armVectors(
    side: String,
    wrist: CGPoint,
    handScale: Double,
    body: VNHumanBodyPoseObservation?,
    aspect: Double
  ) -> (upper: [Double], lower: [Double]) {
    let s = side == "left" ? 1.0 : -1.0
    let ownShoulderJoint: VNHumanBodyPoseObservation.JointName = side == "left" ? .leftShoulder : .rightShoulder
    let ownElbowJoint: VNHumanBodyPoseObservation.JointName = side == "left" ? .leftElbow : .rightElbow

    let leftShoulder = body.flatMap { try? $0.recognizedPoint(.leftShoulder) }.flatMap { $0.confidence >= 0.35 ? $0 : nil }
    let rightShoulder = body.flatMap { try? $0.recognizedPoint(.rightShoulder) }.flatMap { $0.confidence >= 0.35 ? $0 : nil }
    let ownShoulder = body.flatMap { try? $0.recognizedPoint(ownShoulderJoint) }.flatMap { $0.confidence >= 0.3 ? $0 : nil }
    let ownElbow = body.flatMap { try? $0.recognizedPoint(ownElbowJoint) }.flatMap { $0.confidence >= 0.3 ? $0 : nil }

    let shoulderSpan: Double
    if let ls = leftShoulder, let rs = rightShoulder {
      shoulderSpan = max(0.08, hypot((Double(ls.location.x) - Double(rs.location.x)) * aspect, Double(ls.location.y) - Double(rs.location.y)))
    } else {
      shoulderSpan = 0.32 * aspect
    }

    let sx = ownShoulder.map { Double($0.location.x) * aspect } ?? (0.5 + 0.16 * s) * aspect
    let sy = ownShoulder.map { Double($0.location.y) } ?? 0.25
    let wx = Double(wrist.x) * aspect
    let wy = Double(wrist.y)

    // 肩幅 = 1.0 単位の 3D 座標へ変換 (上腕 ≈ 0.82、前腕 ≈ 0.74)
    let l1 = 0.82
    let l2 = 0.74
    let armLen = l1 + l2
    let dx = (wx - sx) / shoulderSpan
    let dy = (wy - sy) / shoulderSpan
    // 手の見かけサイズ比 (肩と同じ奥行きなら handScale / shoulderSpan ≈ 0.24) から前方突き出し Z を推定
    let sizeRatio = TrackingMath.clamp(handScale / max(0.02, 0.24 * shoulderSpan), min: 0.65, max: 2.2)
    let dz = TrackingMath.clamp(0.16 * armLen + (1.0 - 1.0 / sizeRatio) * 1.55, min: -0.08 * armLen, max: 0.90 * armLen)

    // 肘が画面内に映っているときだけ観測肘をスイベル方向としてブレンド
    var obsElbow: (Double, Double, Double)? = nil
    var elbowConf = 0.0
    if let e = ownElbow {
      let inFrame = e.location.y >= 0.03 && e.location.y <= 0.98 && e.location.x >= -0.05 && e.location.x <= 1.05
      if inFrame && e.confidence >= 0.35 {
        elbowConf = TrackingMath.clamp((Double(e.confidence) - 0.35) / 0.45, min: 0, max: 0.75)
        obsElbow = ((Double(e.location.x) * aspect - sx) / shoulderSpan, (Double(e.location.y) - sy) / shoulderSpan, dz * 0.35)
      }
    }

    let solved = solveTwoBoneArm3D(
      sideSign: s,
      wrist: (dx, dy, dz),
      l1: l1,
      l2: l2,
      observedElbow: obsElbow,
      elbowConfidence: elbowConf
    )
    return (
      [TrackingMath.round3(solved.upper.0), TrackingMath.round3(solved.upper.1), TrackingMath.round3(solved.upper.2)],
      [TrackingMath.round3(solved.lower.0), TrackingMath.round3(solved.lower.1), TrackingMath.round3(solved.lower.2)]
    )
  }

  private func solveTwoBoneArm3D(
    sideSign s: Double,
    wrist: (Double, Double, Double),
    l1: Double,
    l2: Double,
    observedElbow: (Double, Double, Double)?,
    elbowConfidence: Double
  ) -> (upper: (Double, Double, Double), lower: (Double, Double, Double)) {
    let dot = { (a: (Double, Double, Double), b: (Double, Double, Double)) -> Double in
      a.0 * b.0 + a.1 * b.1 + a.2 * b.2
    }
    let norm = { (v: (Double, Double, Double)) -> Double in
      sqrt(v.0 * v.0 + v.1 * v.1 + v.2 * v.2)
    }
    let normalize = { (v: (Double, Double, Double)) -> (Double, Double, Double) in
      let n = norm(v)
      return n > 1e-8 ? (v.0 / n, v.1 / n, v.2 / n) : (0, 0, 0)
    }
    let orthogonalize = { (v: (Double, Double, Double), axis: (Double, Double, Double)) -> (Double, Double, Double)? in
      let p = dot(v, axis)
      let o = (v.0 - p * axis.0, v.1 - p * axis.1, v.2 - p * axis.2)
      let n = norm(o)
      return n > 1e-5 ? (o.0 / n, o.1 / n, o.2 / n) : nil
    }

    let dist = norm(wrist)
    if dist < 1e-4 {
      return (normalize((0.15 * s, -0.95, 0.1)), normalize((-0.1 * s, 0.8, 0.55)))
    }
    let dir = (wrist.0 / dist, wrist.1 / dist, wrist.2 / dist)
    let minDist = abs(l1 - l2) + 0.04 * (l1 + l2)
    let maxDist = (l1 + l2) * 0.992
    let reach = TrackingMath.clamp(dist, min: minDist, max: maxDist)
    let cosA = TrackingMath.clamp((l1 * l1 + reach * reach - l2 * l2) / (2 * l1 * reach), min: -1, max: 1)
    let sinA = sqrt(max(0.0, 1.0 - cosA * cosA))

    let crossing = wrist.0 * s < 0
    let naturalPref = crossing ? (0.6 * s, -1.0, -0.25) : (0.45 * s, -1.0, -0.35)
    let fallbackPref = (0.5 * s, 0.0, -1.0)
    let natPerp = orthogonalize(naturalPref, dir) ?? orthogonalize(fallbackPref, dir) ?? (s, 0.0, 0.0)

    var pole = natPerp
    let conf = TrackingMath.clamp(elbowConfidence, min: 0, max: 0.85)
    if let obs = observedElbow, conf > 0.01 {
      let obsProj = dot(obs, dir)
      let obsPerpLen = norm((obs.0 - obsProj * dir.0, obs.1 - obsProj * dir.1, obs.2 - obsProj * dir.2))
      if obsPerpLen > 0.08 * l1, let obsPerp = orthogonalize(obs, dir) {
        let align = dot(obsPerp, natPerp)
        let safeConf = align < -0.5 ? conf * 0.35 : conf
        let blended = (
          natPerp.0 * (1 - safeConf) + obsPerp.0 * safeConf,
          natPerp.1 * (1 - safeConf) + obsPerp.1 * safeConf,
          natPerp.2 * (1 - safeConf) + obsPerp.2 * safeConf
        )
        pole = orthogonalize(blended, dir) ?? natPerp
      }
    }

    let elbow = (
      dir.0 * (l1 * cosA) + pole.0 * (l1 * sinA),
      dir.1 * (l1 * cosA) + pole.1 * (l1 * sinA),
      dir.2 * (l1 * cosA) + pole.2 * (l1 * sinA)
    )
    let clampedWrist = (dir.0 * reach, dir.1 * reach, dir.2 * reach)
    let upper = normalize(elbow)
    let lower = normalize((clampedWrist.0 - elbow.0, clampedWrist.1 - elbow.1, clampedWrist.2 - elbow.2))
    return (upper, lower)
  }
}
