import type { Bridge } from '../shared/channels.ts'

declare global {
  interface Window {
    readonly bridge: Bridge
  }

  /** Chromium の API。TypeScript の標準の型定義にはまだ含まれない */
  class MediaStreamTrackProcessor {
    constructor(init: { track: MediaStreamTrack; maxBufferSize?: number })
    readonly readable: ReadableStream<VideoFrame>
  }
}
