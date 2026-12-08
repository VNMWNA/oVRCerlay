import Darwin
import Foundation
import Network

/// Mac / Windows 共通の LAN UDP クライアント。
/// - モーション送信: NWConnection (UDP)
/// - デスクトップ設定同期 (cfg / pause): 同じ UDP ソケットの双方向受信
/// - PC 自動検出: POSIX UDP ブロードキャスト (255.255.255.255 + サブネットブロードキャスト)
final class UdpTrackingClient {
  private let queue = DispatchQueue(label: "com.vnmwna.ovrcerlay.tracker.udp", qos: .userInteractive)
  private let encoder = JSONEncoder()
  private let decoder = JSONDecoder()
  private var connection: NWConnection?
  private let onConfig: @Sendable (ConfigPacket) -> Void
  private let onPause: @Sendable () -> Void
  private let onError: @Sendable (String) -> Void

  init(
    onConfig: @escaping @Sendable (ConfigPacket) -> Void,
    onPause: @escaping @Sendable () -> Void,
    onError: @escaping @Sendable (String) -> Void
  ) {
    self.onConfig = onConfig
    self.onPause = onPause
    self.onError = onError
  }

  func connect(host: String, port: UInt16) {
    disconnect(pin: nil)
    guard let nwPort = NWEndpoint.Port(rawValue: port) else {
      onError("ポート番号が不正です")
      return
    }
    let conn = NWConnection(host: NWEndpoint.Host(host), port: nwPort, using: .udp)
    connection = conn
    conn.stateUpdateHandler = { [weak self] state in
      if case .failed(let err) = state {
        self?.onError("通信エラー: \(err.localizedDescription)")
      }
    }
    conn.start(queue: queue)
    receiveNext(on: conn)
  }

  func send(_ data: Data) {
    queue.async { [weak self] in
      guard let conn = self?.connection else { return }
      conn.send(content: data, completion: .idempotent)
    }
  }

  func disconnect(pin: String?) {
    queue.async { [weak self] in
      guard let self, let conn = self.connection else { return }
      self.connection = nil
      if let pin, !pin.isEmpty, let bye = try? self.encoder.encode(ByePacket(pin: pin)) {
        conn.send(content: bye, completion: .contentProcessed { _ in
          conn.cancel()
        })
      } else {
        conn.cancel()
      }
    }
  }

  private func receiveNext(on conn: NWConnection) {
    conn.receiveMessage { [weak self] data, _, _, error in
      guard let self, self.connection === conn else { return }
      if let data, !data.isEmpty {
        self.handleIncoming(data)
      }
      if error == nil {
        self.receiveNext(on: conn)
      }
    }
  }

  private func handleIncoming(_ data: Data) {
    guard let packet = try? decoder.decode(ConfigPacket.self, from: data), packet.v == 1 else {
      return
    }
    if packet.t == "cfg" {
      onConfig(packet)
    } else if packet.t == "pause" {
      onPause()
    }
  }
}

/// 同一 Wi-Fi 上の Mac / Windows 版 oVRCerlay を UDP ブロードキャストで自動検出する
enum LanDiscoverer {
  static func discover(port: UInt16, timeoutSeconds: Double = 1.4) async -> [DiscoveredHost] {
    await withCheckedContinuation { continuation in
      DispatchQueue.global(qos: .userInitiated).async {
        let found = runSyncDiscovery(port: port, timeoutSeconds: timeoutSeconds)
        continuation.resume(returning: found)
      }
    }
  }

  private static func runSyncDiscovery(port: UInt16, timeoutSeconds: Double) -> [DiscoveredHost] {
    let fd = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
    guard fd >= 0 else { return [] }
    defer { close(fd) }

    var broadcastEnable: Int32 = 1
    setsockopt(fd, SOL_SOCKET, SO_BROADCAST, &broadcastEnable, socklen_t(MemoryLayout<Int32>.size))

    var timeout = timeval(tv_sec: 0, tv_usec: 250_000)
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))

    var bindAddr = sockaddr_in()
    bindAddr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    bindAddr.sin_family = sa_family_t(AF_INET)
    bindAddr.sin_port = 0
    bindAddr.sin_addr = in_addr(s_addr: INADDR_ANY)
    _ = withUnsafePointer(to: &bindAddr) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
      }
    }

    guard let payload = try? JSONEncoder().encode(DiscoverPacket()) else { return [] }
    let targets = broadcastTargets()

    func sendProbes() {
      for targetIp in targets {
        var dst = sockaddr_in()
        dst.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        dst.sin_family = sa_family_t(AF_INET)
        dst.sin_port = port.bigEndian
        inet_pton(AF_INET, targetIp, &dst.sin_addr)
        payload.withUnsafeBytes { raw in
          guard let base = raw.baseAddress else { return }
          withUnsafePointer(to: &dst) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { addrPtr in
              _ = sendto(fd, base, payload.count, 0, addrPtr, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
          }
        }
      }
    }

    sendProbes()
    let deadline = Date().addingTimeInterval(timeoutSeconds)
    var nextProbe = Date().addingTimeInterval(0.45)
    var results: [String: DiscoveredHost] = [:]
    var buffer = [UInt8](repeating: 0, count: 2048)

    while Date() < deadline {
      if Date() >= nextProbe {
        sendProbes()
        nextProbe = Date().addingTimeInterval(0.45)
      }
      var fromAddr = sockaddr_in()
      var fromLen = socklen_t(MemoryLayout<sockaddr_in>.size)
      let received = withUnsafeMutablePointer(to: &fromAddr) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { addrPtr in
          recvfrom(fd, &buffer, buffer.count, 0, addrPtr, &fromLen)
        }
      }
      guard received > 0 else { continue }
      let data = Data(buffer[0..<received])
      guard let hello = try? JSONDecoder().decode(HelloPacket.self, from: data),
            hello.v == 1,
            hello.t == "hello" else {
        continue
      }
      var ipChars = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
      var addrCopy = fromAddr.sin_addr
      if inet_ntop(AF_INET, &addrCopy, &ipChars, socklen_t(INET_ADDRSTRLEN)) != nil {
        let ip = String(cString: ipChars)
        let host = DiscoveredHost(ip: ip, port: hello.port, hostname: hello.host, platform: hello.platform ?? "")
        results[host.id] = host
      }
    }

    return results.values.sorted { $0.hostname.localizedCaseInsensitiveCompare($1.hostname) == .orderedAscending }
  }

  /// 255.255.255.255 に加え、端末の各 IPv4 インターフェースのサブネットブロードキャストも列挙する
  private static func broadcastTargets() -> [String] {
    var ips = Set<String>(["255.255.255.255"])
    var ifaddr: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return Array(ips) }
    defer { freeifaddrs(ifaddr) }

    var ptr: UnsafeMutablePointer<ifaddrs>? = first
    while let current = ptr {
      let flags = Int32(current.pointee.ifa_flags)
      let isUp = (flags & IFF_UP) != 0
      let hasBroadcast = (flags & IFF_BROADCAST) != 0
      let isLoopback = (flags & IFF_LOOPBACK) != 0
      if isUp && hasBroadcast && !isLoopback,
         let dst = current.pointee.ifa_dstaddr,
         dst.pointee.sa_family == UInt8(AF_INET) {
        var sin = dst.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee.sin_addr }
        var buf = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
        if inet_ntop(AF_INET, &sin, &buf, socklen_t(INET_ADDRSTRLEN)) != nil {
          ips.insert(String(cString: buf))
        }
      }
      ptr = current.pointee.ifa_next
    }
    return Array(ips)
  }
}
