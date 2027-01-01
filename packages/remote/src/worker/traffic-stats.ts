import { createEmptyTrafficStats } from "@antigravity-tether/shared";
import type { TrafficStats } from "@antigravity-tether/shared";
import type { TrafficBucketKey } from "./http-proxy.ts";

/**
 * Tracks per-bucket active/total connections and upload/download byte counters.
 */
export class TrafficStatsTracker {
  private readonly traffic: TrafficStats = createEmptyTrafficStats();
  private readonly onChange?: () => void;

  constructor(onChange?: () => void) {
    this.onChange = onChange;
  }

  recordConnectionStart(bucket: TrafficBucketKey): void {
    this.traffic[bucket].activeConnections += 1;
    this.traffic[bucket].totalConnections += 1;
    this.onChange?.();
  }

  recordConnectionEnd(bucket: TrafficBucketKey): void {
    if (this.traffic[bucket].activeConnections > 0) {
      this.traffic[bucket].activeConnections -= 1;
    }
    this.onChange?.();
  }

  recordBytesUp(bucket: TrafficBucketKey, bytes: number): void {
    this.traffic[bucket].bytesUp += bytes;
    this.onChange?.();
  }

  recordBytesDown(bucket: TrafficBucketKey, bytes: number): void {
    this.traffic[bucket].bytesDown += bytes;
    this.onChange?.();
  }

  getSnapshot(): TrafficStats {
    return {
      ideAgyProxy: { ...this.traffic.ideAgyProxy },
      terminalDirect: { ...this.traffic.terminalDirect },
      terminalProxy: { ...this.traffic.terminalProxy },
    };
  }
}
