export interface TunnelEndpoint {
  host: string;
  port: number;
}

export interface ParsedTunnelUri {
  host: string;
  port: number;
  raw: string;
  candidates: TunnelEndpoint[];
}

function unbracketIpv6(hostname: string): string {
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

function defaultPortForProtocol(protocol: string): number | null {
  switch (protocol) {
    case "http:":
    case "ws:":
      return 80;
    case "https:":
    case "wss:":
      return 443;
    default:
      return null;
  }
}

/**
 * Parses a URI returned by `vscode.env.asExternalUri(...)` (such as
 * `http://127.0.0.1:17891`, `http://localhost:54321`, or `http://[::1]:17891`)
 * and builds an ordered list of loopback TCP dial candidates preserving the mapped port.
 */
export function parseTunnelUri(uriString: string): ParsedTunnelUri {
  const raw = uriString.trim();
  if (raw.length === 0) {
    throw new Error("Tunnel URI must not be empty");
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch (err) {
    throw new Error(
      `Invalid tunnel URI "${raw}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const host = unbracketIpv6(parsed.hostname.toLowerCase());
  if (host.length === 0) {
    throw new Error(`Tunnel URI "${raw}" is missing a host`);
  }

  let port: number;
  if (parsed.port.length > 0) {
    port = Number(parsed.port);
  } else {
    const inferred = defaultPortForProtocol(parsed.protocol);
    if (inferred === null) {
      throw new Error(`Tunnel URI "${raw}" is missing an explicit port`);
    }
    port = inferred;
  }

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Tunnel URI "${raw}" has an invalid port: ${parsed.port}`);
  }

  const candidates: TunnelEndpoint[] = [];
  const addCandidate = (candidateHost: string): void => {
    if (!candidates.some((c) => c.host === candidateHost && c.port === port)) {
      candidates.push({ host: candidateHost, port });
    }
  };

  if (host === "127.0.0.1") {
    addCandidate("127.0.0.1");
    addCandidate("::1");
  } else if (host === "::1") {
    addCandidate("::1");
    addCandidate("127.0.0.1");
  } else if (host === "localhost") {
    addCandidate("127.0.0.1");
    addCandidate("::1");
    addCandidate("localhost");
  } else {
    addCandidate(host);
  }

  return {
    host,
    port,
    raw,
    candidates,
  };
}
