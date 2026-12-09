import ARKit
import AVFoundation
import Combine
import Foundation
import ImageIO
import UIKit

/// ARSessionDelegate (非メインスレッド) から安全に参照する最小限の同期状態。
/// ARFrame を非同期 Task へ持ち越さず即座に解放するために使う。
private final class ARDispatchState: @unchecked Sendable {
  struct Snapshot {
    let active: Bool
    let orientation: UIInterfaceOrientation
    let shouldRunVision: Bool
    let wantPose: Bool
    let wantHands: Bool
  }

  private let lock = NSLock()
  private var streaming = false
  private var trueDepth = false
  private var pose = true
  private var hands = false
  private var orientation: UIInterfaceOrientation = .portrait
  private var visionBusy = false
  private var frameCount = 0

  func update(streaming: Bool, trueDepth: Bool, pose: Bool, hands: Bool, orientation: UIInterfaceOrientation) {
    lock.lock()
    self.streaming = streaming
    self.trueDepth = trueDepth
    self.pose = pose
    self.hands = hands
    self.orientation = orientation
    lock.unlock()
  }

  func resetVision() {
    lock.lock()
    visionBusy = false
    frameCount = 0
    lock.unlock()
  }

  func beginFrame() -> Snapshot {
    lock.lock()
    defer { lock.unlock() }
    guard streaming, trueDepth else {
      return Snapshot(active: false, orientation: orientation, shouldRunVision: false, wantPose: false, wantHands: false)
    }
    frameCount += 1
    let runVision = (pose || hands) && !visionBusy && frameCount % 2 == 0
    if runVision { visionBusy = true }
    return Snapshot(active: true, orientation: orientation, shouldRunVision: runVision, wantPose: pose, wantHands: hands)
  }

  func finishVision() {
    lock.lock()
    visionBusy = false
    lock.unlock()
  }
}

/// UIInterfaceOrientation (UIDeviceOrientation とは左右が逆) とカメラ位置から Vision 用 EXIF 向きを求める
private func visionOrientationFor(orientation: UIInterfaceOrientation, position: CameraPositionChoice) -> CGImagePropertyOrientation {
  switch (position, orientation) {
  case (.front, .portrait): return .right
  case (.front, .portraitUpsideDown): return .left
  // UIInterfaceOrientation.landscapeLeft == UIDeviceOrientation.landscapeRight
  case (.front, .landscapeLeft): return .up
  case (.front, .landscapeRight): return .down
  case (.back, .portrait): return .right
  case (.back, .portraitUpsideDown): return .left
  case (.back, .landscapeLeft): return .down
  case (.back, .landscapeRight): return .up
  default: return .right
  }
}

/// Vision 推論をメインスレッドから切り離し、Swift 6 厳格並行性チェックでも安全に実行するワーカー
private final class VisionWorker: @unchecked Sendable {
  private let queue = DispatchQueue(label: "com.vnmwna.ovrcerlay.tracker.vision", qos: .userInitiated)
  private let estimator = VisionPoseEstimator()

  func run(
    pixelBuffer: CVPixelBuffer,
    orientation: CGImagePropertyOrientation,
    detectFace: Bool = false,
    detectPose: Bool,
    detectHands: Bool,
    completion: @escaping @Sendable (VisionPoseEstimator.Output, Double) -> Void
  ) {
    queue.async { [estimator] in
      let t0 = CACurrentMediaTime()
      let output = estimator.estimate(
        pixelBuffer: pixelBuffer,
        orientation: orientation,
        detectFace: detectFace,
        detectPose: detectPose,
        detectHands: detectHands
      )
      let elapsedMs = (CACurrentMediaTime() - t0) * 1000
      completion(output, elapsedMs)
    }
  }
}

/// 外カメ (および非 TrueDepth 端末のインカメ) 用の AVCaptureSession ヘルパー
private final class VisionCameraCapture: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate, @unchecked Sendable {
  private let sessionQueue = DispatchQueue(label: "com.vnmwna.ovrcerlay.tracker.avsession", qos: .userInitiated)
  private let sampleQueue = DispatchQueue(label: "com.vnmwna.ovrcerlay.tracker.avsample", qos: .userInteractive)
  private let session = AVCaptureSession()
  private let estimator = VisionPoseEstimator()

  private let lock = NSLock()
  private var wantPose = true
  private var wantHands = false
  private var orientation: CGImagePropertyOrientation = .right
  private var frameIndex = 0
  private var lastBody: BodyPayload?
  private var lastLeftHand: HandPayload?
  private var lastRightHand: HandPayload?

  var onFrame: (@Sendable (VisionPoseEstimator.Output, Double) -> Void)?
  var onError: (@Sendable (String) -> Void)?

  func updateConfig(pose: Bool, hands: Bool, orientation: CGImagePropertyOrientation) {
    lock.lock()
    wantPose = pose
    wantHands = hands
    self.orientation = orientation
    if !pose { lastBody = nil }
    if !hands {
      lastLeftHand = nil
      lastRightHand = nil
    }
    lock.unlock()
  }

  func start(position: AVCaptureDevice.Position) {
    sessionQueue.async { [weak self] in
      guard let self else { return }
      self.session.beginConfiguration()
      self.session.inputs.forEach { self.session.removeInput($0) }
      self.session.outputs.forEach { self.session.removeOutput($0) }
      self.session.sessionPreset = .hd1280x720

      let device =
        AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: position)
        ?? AVCaptureDevice.default(for: .video)
      guard let device,
            let input = try? AVCaptureDeviceInput(device: device),
            self.session.canAddInput(input) else {
        self.session.commitConfiguration()
        self.onError?("カメラを起動できません。設定 > プライバシーからカメラを許可してください。")
        return
      }
      self.session.addInput(input)

      let output = AVCaptureVideoDataOutput()
      output.alwaysDiscardsLateVideoFrames = true
      output.videoSettings = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA]
      output.setSampleBufferDelegate(self, queue: self.sampleQueue)
      guard self.session.canAddOutput(output) else {
        self.session.commitConfiguration()
        self.onError?("カメラ出力の初期化に失敗しました。")
        return
      }
      self.session.addOutput(output)
      self.session.commitConfiguration()
      self.session.startRunning()
    }
  }

  func stop() {
    sessionQueue.async { [weak self] in
      guard let self else { return }
      if self.session.isRunning {
        self.session.stopRunning()
      }
    }
  }

  func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
    guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }

    lock.lock()
    frameIndex += 1
    let runBodyHands = frameIndex % 2 == 0
    let pose = wantPose
    let hands = wantHands
    let orient = orientation
    let cachedBody = lastBody
    let cachedLeft = lastLeftHand
    let cachedRight = lastRightHand
    lock.unlock()

    let t0 = CACurrentMediaTime()
    let raw = estimator.estimate(
      pixelBuffer: pixelBuffer,
      orientation: orient,
      detectFace: true,
      detectPose: runBodyHands && pose,
      detectHands: runBodyHands && hands
    )
    let elapsedMs = (CACurrentMediaTime() - t0) * 1000

    let out: VisionPoseEstimator.Output
    if runBodyHands {
      lock.lock()
      lastBody = pose ? raw.body : nil
      lastLeftHand = hands ? raw.leftHand : nil
      lastRightHand = hands ? raw.rightHand : nil
      lock.unlock()
      out = raw
    } else {
      out = VisionPoseEstimator.Output(
        face: raw.face,
        body: pose ? cachedBody : nil,
        leftHand: hands ? cachedLeft : nil,
        rightHand: hands ? cachedRight : nil
      )
    }
    onFrame?(out, elapsedMs)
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
  @Published var cameraPosition: CameraPositionChoice {
    didSet {
      UserDefaults.standard.set(cameraPosition.rawValue, forKey: "ovrcerlay.cameraPosition")
      syncPipelineState()
      if isStreaming {
        restartCameraPipeline()
      }
    }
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
  var usesTrueDepth: Bool { cameraPosition == .front && isTrueDepthSupported }
  private var trackingMode: String {
    if usesTrueDepth { return "arkit" }
    return cameraPosition == .back ? "vision-back" : "vision-front"
  }

  private let arSession = ARSession()
  private let arState = ARDispatchState()
  private let visionWorker = VisionWorker()
  private let visionCamera = VisionCameraCapture()
  private let jsonEncoder = JSONEncoder()
  private var udpClient: UdpTrackingClient?
  private var orientationObserver: NSObjectProtocol?

  private var latestVision = VisionPoseEstimator.Output(face: nil, body: nil, leftHand: nil, rightHand: nil)
  private var effectivePose = true
  private var effectiveHands = false
  private var desktopPose = true
  private var desktopHands = false
  private var seq = 0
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
    let savedCam = d.string(forKey: "ovrcerlay.cameraPosition").flatMap(CameraPositionChoice.init(rawValue:)) ?? .front
    self.cameraPosition = savedCam
    self.followDesktopOptions = d.object(forKey: "ovrcerlay.followDesktop") as? Bool ?? true
    self.localPoseEnabled = d.object(forKey: "ovrcerlay.pose") as? Bool ?? true
    self.localHandsEnabled = d.object(forKey: "ovrcerlay.hands") as? Bool ?? false
    super.init()
    arSession.delegate = self
    visionCamera.onFrame = { [weak self] output, elapsedMs in
      Task { @MainActor [weak self] in
        self?.handleVisionCameraFrame(output: output, elapsedMs: elapsedMs)
      }
    }
    visionCamera.onError = { [weak self] msg in
      Task { @MainActor [weak self] in
        self?.errorText = msg
        self?.stop()
      }
    }
    orientationObserver = NotificationCenter.default.addObserver(
      forName: UIDevice.orientationDidChangeNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      Task { @MainActor [weak self] in
        self?.syncPipelineState()
      }
    }
    syncEffectiveFlags()
  }

  deinit {
    if let orientationObserver {
      NotificationCenter.default.removeObserver(orientationObserver)
    }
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
        self.errorText = "PC が見つかりませんでした。同じ Wi-Fi に接続し、PC 側で「iPhone で動かす」を ON にしてください。見つからないときは QR コードを読み取ってください。"
      } else if self.host.isEmpty, let first = hosts.first {
        self.selectDiscoveredHost(first)
      }
    }
  }

  func start() {
    errorText = ""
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
    fpsFrames = 0
    inferenceSum = 0
    fpsSince = CACurrentMediaTime()
    desktopConnected = false
    desktopPaused = false
    latestVision = VisionPoseEstimator.Output(face: nil, body: nil, leftHand: nil, rightHand: nil)
    lastDesktopReplyAt = .distantPast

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
          self.statusText = "送信中 (\(trimmedHost):\(port) / \(self.cameraPosition.shortLabel))"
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

    UIApplication.shared.isIdleTimerDisabled = true
    isStreaming = true
    syncEffectiveFlags()
    startCameraPipeline()
    statusText = "接続中 (\(trimmedHost):\(port))…"
  }

  func stop() {
    isStreaming = false
    syncPipelineState()
    arSession.pause()
    visionCamera.stop()
    udpClient?.disconnect(pin: currentPin)
    udpClient = nil
    UIApplication.shared.isIdleTimerDisabled = false
    desktopConnected = false
    desktopPaused = false
    faceDetected = false
    bodyDetected = false
    handsDetected = false
    fps = 0
    inferenceMs = 0
    statusText = "停止中"
  }

  private func startCameraPipeline() {
    arSession.pause()
    visionCamera.stop()
    arState.resetVision()
    latestVision = VisionPoseEstimator.Output(face: nil, body: nil, leftHand: nil, rightHand: nil)
    fpsFrames = 0
    inferenceSum = 0
    fpsSince = CACurrentMediaTime()
    syncPipelineState()

    if usesTrueDepth {
      let config = ARFaceTrackingConfiguration()
      config.isLightEstimationEnabled = false
      config.worldAlignment = .camera
      if #available(iOS 13.0, *) {
        config.maximumNumberOfTrackedFaces = 1
      }
      arSession.run(config, options: [.resetTracking, .removeExistingAnchors])
    } else {
      visionCamera.start(position: cameraPosition == .back ? .back : .front)
    }
  }

  private func restartCameraPipeline() {
    startCameraPipeline()
  }

  private func syncEffectiveFlags() {
    effectivePose = followDesktopOptions ? desktopPose : localPoseEnabled
    effectiveHands = followDesktopOptions ? desktopHands : localHandsEnabled
    if !effectivePose && !effectiveHands {
      latestVision = VisionPoseEstimator.Output(face: nil, body: nil, leftHand: nil, rightHand: nil)
    }
    syncPipelineState()
  }

  private func syncPipelineState() {
    let uiOrientation = currentInterfaceOrientation()
    arState.update(
      streaming: isStreaming,
      trueDepth: usesTrueDepth,
      pose: effectivePose,
      hands: effectiveHands,
      orientation: uiOrientation
    )
    let cgOrientation = visionOrientationFor(orientation: uiOrientation, position: cameraPosition)
    visionCamera.updateConfig(pose: effectivePose, hands: effectiveHands, orientation: cgOrientation)
  }

  private func currentInterfaceOrientation() -> UIInterfaceOrientation {
    let scene = UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .first { $0.activationState == .foregroundActive }
      ?? UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
    return scene?.interfaceOrientation ?? .portrait
  }

  private func handleVisionCameraFrame(output: VisionPoseEstimator.Output, elapsedMs: Double) {
    guard isStreaming, !usesTrueDepth else { return }
    emitMotionPacket(
      face: output.face,
      body: effectivePose ? output.body : nil,
      leftHand: effectiveHands ? output.leftHand : nil,
      rightHand: effectiveHands ? output.rightHand : nil,
      elapsedMs: elapsedMs
    )
  }

  private func emitMotionPacket(
    face: FacePayload?,
    body: BodyPayload?,
    leftHand: HandPayload?,
    rightHand: HandPayload?,
    elapsedMs: Double
  ) {
    seq += 1
    fpsFrames += 1
    inferenceSum += elapsedMs

    let now = CACurrentMediaTime()
    if now - fpsSince >= 0.5 {
      let elapsed = max(0.001, now - fpsSince)
      fps = Double(fpsFrames) / elapsed
      inferenceMs = inferenceSum / Double(max(1, fpsFrames))
      fpsFrames = 0
      inferenceSum = 0
      fpsSince = now
      faceDetected = face != nil
      bodyDetected = body != nil
      handsDetected = leftHand != nil || rightHand != nil
      // 画面向きが変わっていた場合にも確実に追従する (毎フレームではなく 0.5 秒おき)
      syncPipelineState()
      if desktopConnected && Date().timeIntervalSince(lastDesktopReplyAt) > 4.0 {
        desktopConnected = false
        statusText = "送信中（PC 応答待ち — コードやポートを確認）"
      }
    }

    let packet = MotionPacket(
      pin: currentPin,
      seq: seq,
      device: deviceName,
      mode: trackingMode,
      fps: fps,
      ms: inferenceMs,
      face: face,
      body: body,
      leftHand: leftHand,
      rightHand: rightHand
    )
    if let data = try? jsonEncoder.encode(packet) {
      udpClient?.send(data)
    }
  }
}

extension TrackingEngine: ARSessionDelegate {
  nonisolated func session(_ session: ARSession, didUpdate frame: ARFrame) {
    let start = CACurrentMediaTime()
    let snap = arState.beginFrame()
    guard snap.active else { return }

    // ARFrame を Task へ保持させないため、姿勢と 52 表情をこの場で同期抽出して即解放する
    let faceAnchor = frame.anchors.compactMap { $0 as? ARFaceAnchor }.first(where: { $0.isTracked })
    let facePayload: FacePayload? = faceAnchor.map { anchor in
      let faceInView = frame.camera.viewMatrix(for: snap.orientation) * anchor.transform
      let pose = TrackingMath.decomposeFaceMatrix(faceInView)
      var shapes: [String: Double] = [:]
      shapes.reserveCapacity(anchor.blendShapes.count)
      for (key, num) in anchor.blendShapes {
        // ARKit の rawValue (_L/_R) を Left/Right に正規化し、全 52 キーを揃えて送る
        let name = TrackingMath.normalizeBlendShapeKey(key.rawValue)
        shapes[name] = TrackingMath.round3(num.doubleValue)
      }
      return FacePayload(yaw: pose.yaw, pitch: pose.pitch, roll: pose.roll, position: pose.positionCm, shapes: shapes)
    }

    if snap.shouldRunVision {
      let cgOrientation = visionOrientationFor(orientation: snap.orientation, position: .front)
      let stateRef = arState
      visionWorker.run(
        pixelBuffer: frame.capturedImage,
        orientation: cgOrientation,
        detectFace: false,
        detectPose: snap.wantPose,
        detectHands: snap.wantHands
      ) { [weak self] result, _ in
        stateRef.finishVision()
        Task { @MainActor [weak self] in
          self?.latestVision = result
        }
      }
    }

    let elapsedMs = (CACurrentMediaTime() - start) * 1000
    Task { @MainActor [weak self] in
      guard let self, self.isStreaming, self.usesTrueDepth else { return }
      let visionOut = self.latestVision
      self.emitMotionPacket(
        face: facePayload,
        body: self.effectivePose ? visionOut.body : nil,
        leftHand: self.effectiveHands ? visionOut.leftHand : nil,
        rightHand: self.effectiveHands ? visionOut.rightHand : nil,
        elapsedMs: elapsedMs
      )
    }
  }

  nonisolated func session(_ session: ARSession, didFailWithError error: Error) {
    Task { @MainActor [weak self] in
      self?.errorText = "ARKit エラー: \(error.localizedDescription)"
      self?.stop()
    }
  }
}
