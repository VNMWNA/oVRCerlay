import Foundation
import simd

/// oVRCerlay デスクトップ側 (src/main/tracking/iphone-receiver.ts) と 1 対 1 で対応する UDP パケット定義。
/// 映像フレームは一切送信せず、顔・体・手の数値のみを送る。

struct FacePayload: Codable, Sendable {
  let yaw: Double
  let pitch: Double
  let roll: Double
  /// cm: x+ = 本人の左, y+ = 上, z+ = カメラ側
  let position: [Double]
  let shapes: [String: Double]
}

struct BodyPayload: Codable, Sendable {
  let roll: Double
  let yaw: Double
}

struct HandPayload: Codable, Sendable {
  /// MediaPipe 互換 21 点。アバター座標 (x=本人の左, y=上, z=手前)
  let points: [[Double]]
  /// 肩→肘の方向ベクトル
  let upper: [Double]
  /// 肘→手首の方向ベクトル
  let lower: [Double]
}

struct MotionPacket: Codable, Sendable {
  let v: Int
  let t: String
  let pin: String
  let seq: Int
  let device: String
  let mode: String?
  let fps: Double
  let ms: Double
  let face: FacePayload?
  let body: BodyPayload?
  let leftHand: HandPayload?
  let rightHand: HandPayload?

  init(
    pin: String,
    seq: Int,
    device: String,
    mode: String,
    fps: Double,
    ms: Double,
    face: FacePayload?,
    body: BodyPayload?,
    leftHand: HandPayload?,
    rightHand: HandPayload?
  ) {
    self.v = 1
    self.t = "m"
    self.pin = pin
    self.seq = seq
    self.device = device
    self.mode = mode
    self.fps = TrackingMath.round1(fps)
    self.ms = TrackingMath.round1(ms)
    self.face = face
    self.body = body
    self.leftHand = leftHand
    self.rightHand = rightHand
  }
}

struct ByePacket: Codable, Sendable {
  let v: Int
  let t: String
  let pin: String

  init(pin: String) {
    self.v = 1
    self.t = "bye"
    self.pin = pin
  }
}

struct DiscoverPacket: Encodable, Sendable {
  let v = 1
  let t = "discover"
}

struct HelloPacket: Codable, Sendable {
  let v: Int
  let t: String
  let host: String
  let port: Int
  let platform: String?
}

struct ConfigPacket: Codable, Sendable {
  let v: Int
  let t: String
  let pose: Bool?
  let hands: Bool?
  let fps: Int?
}

struct DiscoveredHost: Identifiable, Hashable, Sendable {
  let ip: String
  let port: Int
  let hostname: String
  let platform: String

  var id: String { "\(ip):\(port)" }

  var platformLabel: String {
    switch platform {
    case "darwin": return "Mac"
    case "win32": return "Windows"
    default: return "PC"
    }
  }
}

struct PairingPayload: Equatable, Sendable {
  let host: String
  let port: Int
  let pin: String

  /// oVRCerlay のコントロールパネルに表示される QR コード (`ovrcerlay://pair?h=...&p=...&c=...`) を解析する
  static func parse(_ raw: String) -> PairingPayload? {
    guard let components = URLComponents(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
          components.scheme?.lowercased() == "ovrcerlay",
          components.host?.lowercased() == "pair",
          let items = components.queryItems else {
      return nil
    }
    // 同じ名前が重複した QR でも落ちないよう、最初の値を使う
    let pairs = items.compactMap { item -> (String, String)? in
      guard let value = item.value else { return nil }
      return (item.name, value)
    }
    let dict = Dictionary(pairs, uniquingKeysWith: { first, _ in first })
    guard let host = dict["h"], !host.isEmpty,
          let portStr = dict["p"], let port = Int(portStr), (1024...65535).contains(port),
          let pin = dict["c"], pin.count == 6, pin.allSatisfy(\.isNumber) else {
      return nil
    }
    return PairingPayload(host: host, port: port, pin: pin)
  }
}

enum CameraPositionChoice: String, CaseIterable, Identifiable, Sendable {
  case front
  case back

  var id: String { rawValue }

  var shortLabel: String {
    switch self {
    case .front: return "インカメ (TrueDepth)"
    case .back: return "外カメ (広角)"
    }
  }
}

enum TrackingMath {
  /// Apple ARKit の BlendShapeLocation.rawValue は "eyeBlink_L" / "eyeBlink_R" 形式。
  /// oVRCerlay 側 (MediaPipe / VRM 互換) の "eyeBlinkLeft" / "eyeBlinkRight" に揃える。
  static func normalizeBlendShapeKey(_ raw: String) -> String {
    if raw.hasSuffix("_L") {
      return String(raw.dropLast(2)) + "Left"
    }
    if raw.hasSuffix("_R") {
      return String(raw.dropLast(2)) + "Right"
    }
    return raw
  }

  static func round1(_ value: Double) -> Double {
    guard value.isFinite else { return 0 }
    return (value * 10).rounded() / 10
  }

  static func round3(_ value: Double) -> Double {
    guard value.isFinite else { return 0 }
    return (value * 1000).rounded() / 1000
  }

  static func clamp(_ value: Double, min low: Double = 0, max high: Double = 1) -> Double {
    Swift.min(high, Swift.max(low, value))
  }

  /// 列優先 4x4 変換行列 (viewMatrix * faceAnchor.transform) を oVRCerlay の
  /// YXZ オイラー角と位置 (cm) へ分解する。src/shared/rotation.ts の decomposeFaceMatrix と同一仕様。
  static func decomposeFaceMatrix(_ m: simd_float4x4) -> (yaw: Double, pitch: Double, roll: Double, positionCm: [Double]) {
    let c0 = m.columns.0
    let c1 = m.columns.1
    let c2 = m.columns.2
    let c3 = m.columns.3
    let s0 = max(1e-6, Double(simd_length(SIMD3<Float>(c0.x, c0.y, c0.z))))
    let s1 = max(1e-6, Double(simd_length(SIMD3<Float>(c1.x, c1.y, c1.z))))
    let s2 = max(1e-6, Double(simd_length(SIMD3<Float>(c2.x, c2.y, c2.z))))
    let r00 = Double(c0.x) / s0
    let r10 = Double(c0.y) / s0
    let r20 = Double(c0.z) / s0
    let r11 = Double(c1.y) / s1
    let r02 = Double(c2.x) / s2
    let r12 = Double(c2.y) / s2
    let r22 = Double(c2.z) / s2

    let pitch = asin(clamp(-r12, min: -1, max: 1))
    let yaw: Double
    let roll: Double
    if abs(r12) < 0.9999 {
      yaw = atan2(r02, r22)
      roll = atan2(r10, r11)
    } else {
      yaw = atan2(-r20, r00)
      roll = 0
    }
    let positionCm = [
      round3(Double(c3.x) * 100),
      round3(Double(c3.y) * 100),
      round3(Double(c3.z) * 100)
    ]
    return (round3(yaw), round3(pitch), round3(roll), positionCm)
  }
}
