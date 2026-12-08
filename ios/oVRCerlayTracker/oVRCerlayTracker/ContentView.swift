import SwiftUI

private extension Color {
  static let bgDark = Color(red: 0.08, green: 0.095, blue: 0.115)
  static let panelDark = Color(red: 0.11, green: 0.135, blue: 0.16)
  static let accentMint = Color(red: 0.37, green: 0.88, blue: 0.815)
  static let warnAmber = Color(red: 1.0, green: 0.70, blue: 0.36)
}

struct ContentView: View {
  @StateObject private var engine = TrackingEngine()
  @State private var showScanner = false
  @State private var dimmed = false

  var body: some View {
    ZStack {
      Color.bgDark.ignoresSafeArea()

      ScrollView {
        VStack(alignment: .leading, spacing: 14) {
          headerCard
          if engine.isStreaming {
            metricsCard
          }
          connectionCard
          optionsCard
          actionButton
        }
        .padding(16)
      }

      if dimmed && engine.isStreaming {
        Color.black
          .ignoresSafeArea()
          .overlay(
            VStack(spacing: 10) {
              Text("省電力モードで送信中")
                .font(.footnote)
                .foregroundStyle(.white.opacity(0.35))
              Text("画面をタップして復帰")
                .font(.caption2)
                .foregroundStyle(.white.opacity(0.22))
            }
          )
          .onTapGesture { dimmed = false }
      }
    }
    .preferredColorScheme(.dark)
    .sheet(isPresented: $showScanner) {
      QRScannerSheet { payload in
        engine.applyPairing(payload)
      }
    }
    .onChange(of: engine.isStreaming) { active in
      if !active { dimmed = false }
    }
  }

  private var headerCard: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack {
        Text("oVRCerlay Tracker")
          .font(.title3.bold())
          .foregroundStyle(.white)
        Spacer()
        statusPill
      }
      Text("iPhone のカメラと処理能力で顔・目・体・手を認識し、数値だけを Mac / Windows の oVRCerlay へ送信します（映像は送信しません）。")
        .font(.caption)
        .foregroundStyle(.secondary)
      if !engine.isTrueDepthSupported {
        Text("TrueDepth 非対応端末のため、Apple Vision モードで動作します。")
          .font(.caption)
          .foregroundStyle(Color.warnAmber)
      }
    }
    .padding(14)
    .background(Color.panelDark, in: RoundedRectangle(cornerRadius: 12))
  }

  private var statusPill: some View {
    HStack(spacing: 6) {
      Circle()
        .fill(engine.desktopConnected ? Color.accentMint : engine.isStreaming ? Color.warnAmber : Color.gray)
        .frame(width: 8, height: 8)
      Text(engine.desktopConnected ? "PC 接続中" : engine.isStreaming ? "送信中" : "停止中")
        .font(.caption.weight(.semibold))
        .foregroundStyle(.white)
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 5)
    .background(.white.opacity(0.08), in: Capsule())
  }

  private var metricsCard: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack {
        Text(engine.statusText)
          .font(.caption)
          .foregroundStyle(.secondary)
        Spacer()
        if engine.batterySaverEnabled {
          Button("画面を暗くする") { dimmed = true }
            .font(.caption.weight(.semibold))
            .foregroundStyle(Color.accentMint)
        }
      }
      HStack(spacing: 12) {
        metricBox("FPS", value: String(format: "%.0f", engine.fps))
        metricBox("処理", value: String(format: "%.1f ms", engine.inferenceMs))
        metricBox("顔", value: engine.faceDetected ? "認識中" : "未検出", active: engine.faceDetected)
        metricBox("体/手", value: [engine.bodyDetected ? "体" : nil, engine.handsDetected ? "手" : nil].compactMap { $0 }.joined(separator: "・").ifEmpty("—"), active: engine.bodyDetected || engine.handsDetected)
      }
    }
    .padding(14)
    .background(Color.panelDark, in: RoundedRectangle(cornerRadius: 12))
  }

  private func metricBox(_ title: String, value: String, active: Bool = true) -> some View {
    VStack(spacing: 2) {
      Text(title)
        .font(.caption2)
        .foregroundStyle(.secondary)
      Text(value)
        .font(.subheadline.monospacedDigit().weight(.semibold))
        .foregroundStyle(active ? Color.accentMint : .secondary)
    }
    .frame(maxWidth: .infinity)
    .padding(.vertical, 6)
    .background(.white.opacity(0.05), in: RoundedRectangle(cornerRadius: 8))
  }

  private var connectionCard: some View {
    VStack(alignment: .leading, spacing: 10) {
      Text("PC への接続 (Mac / Windows)")
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(.secondary)

      HStack(spacing: 10) {
        Button {
          showScanner = true
        } label: {
          Label("QR コード読取", systemImage: "qrcode.viewfinder")
            .frame(maxWidth: .infinity)
            .padding(.vertical, 9)
        }
        .buttonStyle(.borderedProminent)
        .tint(Color.accentMint)
        .foregroundStyle(.black)

        Button {
          engine.discoverHosts()
        } label: {
          Label(engine.isDiscovering ? "検索中…" : "LAN 自動検出", systemImage: "wifi")
            .frame(maxWidth: .infinity)
            .padding(.vertical, 9)
        }
        .buttonStyle(.bordered)
        .disabled(engine.isDiscovering)
      }

      if !engine.discoveredHosts.isEmpty {
        VStack(alignment: .leading, spacing: 6) {
          Text("見つかった PC")
            .font(.caption)
            .foregroundStyle(.secondary)
          ForEach(engine.discoveredHosts) { item in
            Button {
              engine.selectDiscoveredHost(item)
            } label: {
              HStack {
                Image(systemName: item.platform == "darwin" ? "laptopcomputer" : "desktopcomputer")
                VStack(alignment: .leading, spacing: 1) {
                  Text("\(item.hostname) (\(item.platformLabel))")
                    .font(.subheadline.weight(.medium))
                  Text("\(item.ip):\(item.port)")
                    .font(.caption.monospaced())
                    .foregroundStyle(.secondary)
                }
                Spacer()
                if engine.host == item.ip {
                  Image(systemName: "checkmark.circle.fill")
                    .foregroundStyle(Color.accentMint)
                }
              }
              .padding(10)
              .background(.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 8))
            }
            .buttonStyle(.plain)
          }
        }
      }

      VStack(spacing: 8) {
        labeledField("IP アドレス", text: $engine.host, placeholder: "例: 192.168.1.10", keyboard: .numbersAndPunctuation)
        labeledField("UDP ポート", text: $engine.portText, placeholder: "39540", keyboard: .numberPad)
        labeledField("コード (6桁)", text: $engine.pin, placeholder: "123456", keyboard: .numberPad)
      }

      if !engine.errorText.isEmpty {
        Text(engine.errorText)
          .font(.caption)
          .foregroundStyle(Color.warnAmber)
      }
    }
    .padding(14)
    .background(Color.panelDark, in: RoundedRectangle(cornerRadius: 12))
  }

  private func labeledField(_ label: String, text: Binding<String>, placeholder: String, keyboard: UIKeyboardType) -> some View {
    HStack {
      Text(label)
        .font(.subheadline)
        .frame(width: 96, alignment: .leading)
      TextField(placeholder, text: text)
        .keyboardType(keyboard)
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .font(.subheadline.monospaced())
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(.white.opacity(0.07), in: RoundedRectangle(cornerRadius: 8))
    }
  }

  private var optionsCard: some View {
    VStack(alignment: .leading, spacing: 10) {
      Text("カメラ・トラッキング項目")
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(.secondary)
      Picker("使用するカメラ", selection: $engine.cameraPosition) {
        ForEach(CameraPositionChoice.allCases) { choice in
          Text(choice.shortLabel).tag(choice)
        }
      }
      .pickerStyle(.segmented)
      Text(
        engine.cameraPosition == .front
          ? "インカメ: TrueDepth (ARKit 52 表情) で目・まばたき・口を高精細に追跡します。"
          : "外カメ: 広角レンズ + Apple Vision で広い画角の顔・目・体・手を追跡します。iPhone を置き直したあとは PC 側で「基準姿勢をリセット」を押してください。"
      )
      .font(.caption)
      .foregroundStyle(.secondary)
      Toggle("PC の設定（体・手の ON/OFF）に自動同期", isOn: $engine.followDesktopOptions)
        .tint(Color.accentMint)
      if !engine.followDesktopOptions {
        Toggle("肩と体の動きを追う (Vision)", isOn: $engine.localPoseEnabled)
          .tint(Color.accentMint)
        Toggle("手の動きを追う (Vision 21点)", isOn: $engine.localHandsEnabled)
          .tint(Color.accentMint)
      }
      Toggle("省電力ブラックアウトボタンを表示", isOn: $engine.batterySaverEnabled)
        .tint(Color.accentMint)
    }
    .padding(14)
    .background(Color.panelDark, in: RoundedRectangle(cornerRadius: 12))
  }

  private var actionButton: some View {
    Button {
      if engine.isStreaming {
        engine.stop()
      } else {
        engine.start()
      }
    } label: {
      Text(engine.isStreaming ? "トラッキングを停止" : "トラッキングを開始")
        .font(.headline)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 14)
    }
    .buttonStyle(.borderedProminent)
    .tint(engine.isStreaming ? Color.red.opacity(0.85) : Color.accentMint)
    .foregroundStyle(engine.isStreaming ? .white : .black)
  }
}

private extension String {
  func ifEmpty(_ fallback: String) -> String {
    isEmpty ? fallback : self
  }
}
