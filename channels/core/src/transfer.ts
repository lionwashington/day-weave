// A poll waiting for the network isn't work. Once a page has arrived, cover
// cursor changes, original downloads, inbox publication and dispatch together.
// Each daemon owns one platform. Never persist a pause across process death.
export class TransferWindow {
  private active = 0
  private until = 0

  get paused() { return performance.now() < this.until }
  get count() { return this.active }

  pause() {
    if (this.active || this.paused) return false
    this.until = performance.now() + 30_000
    return true
  }

  async track<T>(work: () => Promise<T>): Promise<T> {
    this.active++
    try { return await work() }
    finally { this.active-- }
  }
}

export const transfers = new TransferWindow()
