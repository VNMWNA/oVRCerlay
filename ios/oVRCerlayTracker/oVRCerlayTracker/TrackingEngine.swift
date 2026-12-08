import ARKit
import Combine
import Foundation
import ImageIO
import UIKit

/// Vision 推論をメインスレッドから切り離し、Swift 6 厳格並行性チェックでも安全に実行するワーカー
private final class VisionWorker: @unchecked Sendable {
  private let queue = DispatchQueue(label: "com.vnmwna.ovrcerlay.tracker.vision", qos: .userInitiated)
  private let estimator = VisionPoseEstimator()

  func run(
    pixelBuffer: CVPixelBuffer,
    orientation: CGImagePropertyOrientation,
    detectPose: Bool,
    detectHands: Bool,
    completion: @escaping @Sendable (VisionPoseEstimator.Output) -> Void
  ) {
    queue.async { [estimator] in
      let output = estimator.estimate(
        pixelBuffer: pixelBuffer,
        orientation: orientation,
        detectPose: detectPose,
        detectHands: detectHands
      )
      completion(output)
    }
  }
}

@MainActor
final class TrackingEngine: NSObject, ObservableObject {
  @Published var host: String {
    didSet { UserDefaults.standard.set(host, forKey: "ovrcerlay.host") }
  }
  @Published var portText: String {
    didSet { UserDefaults.standard.set(portText, forKey: "ovrcerlay.port") }
  }
  @Published var pin: String {
    didSet { UserDefaults.standard.set(pin, forKey: "ovrcerlay.pin") }
  }
  @Published var followDesktopOptions: Bool {
    didSet {
      UserDefaults.standard.set(followDesktopOptions, forKey: "ovrcerlay.followDesktop")
      syncEffectiveFlags()
    }
  }
  @Published var localPoseEnabled: Bool {
    didSet {
      UserDefaults.standard.set(localPoseEnabled, forKey: "ovrcerlay.pose")
      syncEffectiveFlags()
    }
  }
  @Published var localHandsEnabled: Bool {
    didSet {
      UserDefaults.standard.set(localHandsEnabled, forKey: "ovrcerlay.hands")
      syncEffectiveFlags()
    }
  }
  @Published var batterySaverEnabled = false

  @Published private(set) var isStreaming = false
  @Published private(set) var desktopConnected = false
  @Published private(set) var desktopPaused = false
  @Published private(set) var faceDetected = false
  @Published private(set) var bodyDetected = false
  @Published private(set) var handsDetected = false
  @Published private(set) var fps: Double = 0
  @Published private(set) var inferenceMs: Double = 0
  @Published private(set) var statusText = "待機中"
  @Published private(set) var errorText = ""
  @Published private(set) var isDiscovering = false
  @Published private(set) var discoveredHosts: [DiscoveredHost] = []

  var isTrueDepthSupported: Bool { ARFaceTrackingConfiguration.isSupported }

  private let session = ARSession()
  private let visionWorker = VisionWorker()
  private var udpClient: UdpTrackingClient?

  private var visionBusy = false
  private var latestVision = VisionPoseEstimator.Output(body: nil, leftHand: nil, rightHand: nil)
  private var effectivePose = true
  private var effectiveHands = false
  private var desktopPose = true
  private var desktopHands = false
  private var seq = 0
  private var frameCount = 0
  private var fpsFrames = 0
  private var fpsSince = CACurrentMediaTime()
  private var inferenceSum = 0.0
  private var currentPin = ""
  private var deviceName = UIDevice.current.name
  private var lastDesktopReplyAt: Date = .distantPast

  override init() {
    let d = UserDefaults.standard
    self.host = d.string(forKey: "ovrcerlay.host") ?? ""
    self.portText = d.string(forKey: "ovrcerlay.port") ?? "39540"
    self.pin = d.string(forKey: "ovrcerlay.pin") ?? ""
    self.followDesktopOptions = d.object(forKey: "ovrcerlay.followDesktop") as? Bool ?? true
    self.localPoseEnabled = d.object(forKey: "ovrcerlay.pose") as? Bool ?? true
    self.localHandsEnabled = d.object(forKey: "ovrcerlay.hands") as? Bool ?? false
    super.init()
    session.delegate = self
    syncEffectiveFlags()
  }

  var parsedPort: UInt16? {
    guard let p = Int(portText.trimmingCharacters(in: .whitespaces)), (1024...65535).contains(p) else {
      return nil
    }
    return UInt16(p)
  }

  func applyPairing(_ payload: PairingPayload) {
    host = payload.host
    portText = String(payload.port)
    pin = payload.pin
    errorText = ""
    if isStreaming {
      stop()
    }
    start()
  }

  func selectDiscoveredHost(_ item: DiscoveredHost) {
    host = item.ip
    portText = String(item.port)
    errorText = ""
  }

  func discoverHosts() {
    guard !isDiscovering else { return }
    let port = parsedPort ?? 39540
    isDiscovering = true
    errorText = ""
    Task {
      let hosts = await LanDiscoverer.discover(port: port)
      self.isDiscovering = false
      self.discoveredHosts = hosts
      if hosts.isEmpty {
        self.errorText = "PC が見つかりませんでした。同じ Wi-Fi に接続し、PC 側で「iPhone で動かす」を ON にしてください。"
      } else if self.host.isEmpty, let first = hosts.first {
        self.selectDiscoveredHost(first)
      }
    }
  }

  func start() {
    errorText = ""
    guard isTrueDepthSupported else {
      errorText = "この端末は TrueDepth カメラ (ARKit フェイストラッキング) に対応していません。"
      return
    }
    let trimmedHost = host.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedHost.isEmpty else {
      errorText = "接続先の PC IP アドレスを入力するか、QR コードを読み取ってください。"
      return
    }
    guard let port = parsedPort else {
      errorText = "ポート番号は 1024〜65535 の範囲で入力してください。"
      return
    }
    let trimmedPin = pin.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmedPin.count == 6, trimmedPin.allSatisfy(\.isNumber) else {
      errorText = "PC 側に表示されている 6 桁のペアリングコードを入力してください。"
      return
    }

    currentPin = trimmedPin
    deviceName = UIDevice.current.name
    seq = 0
    frameCount = 0
    fpsFrames = 0
    inferenceSum = 0
    fpsSince = CACurrentMediaTime()
    desktopConnected = false
    desktopPaused = false
    visionBusy = false
    latestVision = VisionPoseEstimator.Output(body: nil, leftHand: nil, rightHand: nil)
    lastDesktopReplyAt = .distantPast
    syncEffectiveFlags()

    let client = UdpTrackingClient(
      onConfig: { [weak self] cfg in
        Task { @MainActor [weak self] in
          guard let self, self.isStreaming else { return }
          self.lastDesktopReplyAt = Date()
          self.desktopConnected = true
          self.desktopPaused = false
          if let p = cfg.pose { self.desktopPose = p }
          if let h = cfg.hands { self.desktopHands = h }
          self.syncEffectiveFlags()
          self.statusText = "送信中 (\(trimmedHost):\(port))"
        }
      },
      onPause: { [weak self] in
        Task { @MainActor [weak self] in
          guard let self, self.isStreaming else { return }
          self.desktopPaused = true
          self.desktopConnected = false
          self.statusText = "PC 側が待機状態です"
        }
      },
      onError: { [weak self] message in
        Task { @MainActor [weak self] in
          self?.errorText = message
        }
      }
    )
    udpClient = client
    client.connect(host: trimmedHost, port: port)

    let config = ARFaceTrackingConfiguration()
    config.isLightEstimationEnabled = false
    config.worldAlignment = .camera
    if #available(iOS 13.0, *) {
      config.maximumNumberOfTrackedFaces = 1
    }
    session.run(config, options: [.resetTracking, .removeExistingAnchors])
    UIApplication.shared.isIdleTimerDisabled = true
    isStreaming = true
    statusText = "接続中 (\(trimmedHost):\(port))…"
  }

  func stop() {
    session.pause()
    udpClient?.disconnect(pin: currentPin)
    udpClient = nil
    UIApplication.shared.isIdleTimerDisabled = false
    isStreaming = false
    desktopConnected = false
    desktopPaused = false
    faceDetected = false
    bodyDetected = false
    handsDetected = false
    fps = 0
    inferenceMs = 0
    statusText = "停止中"
  }

  private func syncEffectiveFlags() {
    effectivePose = followDesktopOptions ? desktopPose : localPoseEnabled
    effectiveHands = followDesktopOptions ? desktopHands : localHandsEnabled
    if !effectivePose && !effectiveHands {
      latestVision = VisionPoseEstimator.Output(body: nil, leftHand: nil, rightHand: nil)
    }
  }

  private func currentInterfaceOrientation() -> UIInterfaceOrientation {
    let scene = UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .first { $0.activationState == .foregroundActive }
      ?? UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
    return scene?.interfaceOrientation ?? .portrait
  }

  private func visionOrientation(for orientation: UIInterfaceOrientation) -> CGImagePropertyOrientation {
    switch orientation {
    case .portrait: return .right
    case .portraitUpsideDown: return .left
    case .landscapeLeft: return .down
    case .landscapeRight: return .up
    default: return .right
    }
  }
}

extension TrackingEngine: ARSessionDelegate {
  nonisolated func session(_ session: ARSession, didUpdate frame: ARFrame) {
    let start = CACurrentMediaTime()
    let faceAnchor = frame.anchors.compactMap { $0 as? ARFaceAnchor }.first(where: { $0.isTracked })

    Task { @MainActor [weak self] in
      guard let self, self.isStreaming else { return }
      let orientation = self.currentInterfaceOrientation()
      let facePayload: FacePayload? = faceAnchor.map { anchor in
        let faceInView = frame.camera.viewMatrix(for: orientation) * anchor.transform
        let pose = TrackingMath.decomposeFaceMatrix(faceInView)
        var shapes: [String: Double] = [:]
        shapes.reserveCapacity(anchor.blendShapes.count)
        for (key, num) in anchor.blendShapes {
          let v = TrackingMath.round3(num.doubleValue)
          if v >= 0.001 {
            shapes[key.rawValue] = v
          }
        }
        return FacePayload(yaw: pose.yaw, pitch: pose.pitch, roll: pose.roll, position: pose.positionCm, shapes: shapes)
      }

      self.frameCount += 1
      let wantPose = self.effectivePose
      let wantHands = self.effectiveHands
      let visionOut = self.latestVision
      if (wantPose || wantHands) && !self.visionBusy && self.frameCount % 2 == 0 {
        self.visionBusy = true
        let cgOrientation = self.visionOrientation(for: orientation)
        self.visionWorker.run(
          pixelBuffer: frame.capturedImage,
          orientation: cgOrientation,
          detectPose: wantPose,
          detectHands: wantHands
        ) { [weak self] result in
          Task { @MainActor [weak self] in
            guard let self else { return }
            self.latestVision = result
            self.visionBusy = false
          }
        }
      }

      let elapsedMs = (CACurrentMediaTime() - start) * 1000
      self.seq += 1
      self.fpsFrames += 1
      self.inferenceSum += elapsedMs

      let now = CACurrentMediaTime()
      if now - self.fpsSince >= 0.5 {
        let elapsed = max(0.001, now - self.fpsSince)
        self.fps = Double(self.fpsFrames) / elapsed
        self.inferenceMs = self.inferenceSum / Double(max(1, self.fpsFrames))
        self.fpsFrames = 0
        self.inferenceSum = 0
        self.fpsSince = now
        self.faceDetected = facePayload != nil
        self.bodyDetected = visionOut.body != nil
        self.handsDetected = visionOut.leftHand != nil || visionOut.rightHand != nil
        if self.desktopConnected && Date().timeIntervalSince(self.lastDesktopReplyAt) > 4.0 {
          self.desktopConnected = false
          self.statusText = "送信中（PC 応答待ち — コードやポートを確認）"
        }
      }

      let packet = MotionPacket(
        pin: self.currentPin,
        seq: self.seq,
        device: self.deviceName,
        fps: self.fps,
        ms: self.inferenceMs,
        face: facePayload,
        body: wantPose ? visionOut.body : nil,
        leftHand: wantHands ? visionOut.leftHand : nil,
        rightHand: wantHands ? visionOut.rightHand : nil
      )
      if let data = try? JSONEncoder().encode(packet) {
        self.udpClient?.send(data)
      }
    }
  }

  nonisolated func session(_ session: ARSession, didFailWithError error: Error) {
    Task { @MainActor [weak self] in
      self?.errorText = "ARKit エラー: \(error.localizedDescription)"
      self?.stop()
    }
  }
}
