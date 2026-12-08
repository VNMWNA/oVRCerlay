import AVFoundation
import SwiftUI

struct QRScannerSheet: View {
  let onScanned: (PairingPayload) -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var errorMessage = ""

  var body: some View {
    NavigationStack {
      ZStack {
        QRScannerRepresentable(
          onCode: { code in
            if let payload = PairingPayload.parse(code) {
              UINotificationFeedbackGenerator().notificationOccurred(.success)
              onScanned(payload)
              dismiss()
            } else {
              errorMessage = "oVRCerlay のペアリング用 QR コードではありません"
            }
          },
          onError: { msg in
            errorMessage = msg
          }
        )
        .ignoresSafeArea()

        VStack {
          Spacer()
          VStack(spacing: 8) {
            Text("PC の oVRCerlay に表示された QR コードを枠内に映してください")
              .font(.footnote)
              .foregroundStyle(.white)
              .multilineTextAlignment(.center)
            if !errorMessage.isEmpty {
              Text(errorMessage)
                .font(.caption)
                .foregroundStyle(Color(red: 1.0, green: 0.70, blue: 0.36))
            }
          }
          .padding(14)
          .background(.black.opacity(0.72), in: RoundedRectangle(cornerRadius: 12))
          .padding()
        }
      }
      .navigationTitle("QR コードを読み取る")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("閉じる") { dismiss() }
        }
      }
    }
  }
}

private struct QRScannerRepresentable: UIViewControllerRepresentable {
  let onCode: (String) -> Void
  let onError: (String) -> Void

  func makeUIViewController(context: Context) -> QRScannerViewController {
    let vc = QRScannerViewController()
    vc.onCode = onCode
    vc.onError = onError
    return vc
  }

  func updateUIViewController(_ uiViewController: QRScannerViewController, context: Context) {}
}

private final class QRScannerViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
  var onCode: ((String) -> Void)?
  var onError: ((String) -> Void)?

  private let session = AVCaptureSession()
  private var previewLayer: AVCaptureVideoPreviewLayer?
  private var didScan = false

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .black

    guard let device = AVCaptureDevice.default(for: .video),
          let input = try? AVCaptureDeviceInput(device: device),
          session.canAddInput(input) else {
      onError?("カメラを起動できません。設定 > プライバシーからカメラを許可してください。")
      return
    }
    session.addInput(input)

    let output = AVCaptureMetadataOutput()
    guard session.canAddOutput(output) else {
      onError?("QR コード読み取りの初期化に失敗しました。")
      return
    }
    session.addOutput(output)
    output.setMetadataObjectsDelegate(self, queue: .main)
    output.metadataObjectTypes = [.qr]

    let layer = AVCaptureVideoPreviewLayer(session: session)
    layer.videoGravity = .resizeAspectFill
    layer.frame = view.bounds
    view.layer.addSublayer(layer)
    previewLayer = layer

    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      self?.session.startRunning()
    }
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    previewLayer?.frame = view.bounds
  }

  override func viewWillDisappear(_ animated: Bool) {
    super.viewWillDisappear(animated)
    if session.isRunning {
      DispatchQueue.global(qos: .userInitiated).async { [weak self] in
        self?.session.stopRunning()
      }
    }
  }

  func metadataOutput(
    _ output: AVCaptureMetadataOutput,
    didOutput metadataObjects: [AVMetadataObject],
    from connection: AVCaptureConnection
  ) {
    guard !didScan,
          let obj = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
          let value = obj.stringValue else {
      return
    }
    if PairingPayload.parse(value) != nil {
      didScan = true
      session.stopRunning()
    }
    onCode?(value)
  }
}
