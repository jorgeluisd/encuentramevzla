import { isIP, isIPv6 } from "node:net";

// La escribe la función de CloudFront (infra/lib/open-next-site.ts) sobre lo que mande el visitante.
// x-forwarded-for no sirve: su primer valor lo elige quien hace el pedido.
const VIEWER_IP_HEADER = "x-viewer-ip";
const UNKNOWN = "unknown";

export function clientIp(headers: Pick<Headers, "get">): string {
  const ip = headers.get(VIEWER_IP_HEADER) ?? "";
  return isIP(ip) ? ip : UNKNOWN;
}

// Una conexión IPv6 suele recibir un /64 entero: contar por dirección dejaría rotarla sin límite.
export function clientNetwork(ip: string): string {
  if (!isIPv6(ip)) return ip;
  const [head = "", tail] = ip.split("::");
  const groups = (part: string) => (part === "" ? [] : part.split(":"));
  const left = groups(head);
  const right = groups(tail ?? "");
  const zeros = Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0");
  const network = [...left, ...zeros, ...right].slice(0, 4).map((group) => parseInt(group, 16).toString(16));
  return `${network.join(":")}::/64`;
}
