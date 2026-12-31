import { createConnection } from "node:net";
import { join } from "node:path";

export async function rpc(home: string, body: Record<string, unknown>, protocol = 10) {
  const response = await new Promise<string>((resolve, reject) => {
    const sock = createConnection(join(home, `workspace-v${protocol}.sock`));
    const buf = Buffer.from(JSON.stringify({ v: protocol, body }));
    const header = Buffer.alloc(4);
    header.writeUInt32BE(buf.length);
    let data = Buffer.alloc(0);
    sock
      .on("error", reject)
      .on("connect", () => sock.write(Buffer.concat([header, buf])))
      .on("data", (b) => {
        data = Buffer.concat([data, Buffer.from(b)]);
        if (data.length < 4 || data.length < data.readUint32BE() + 4) return;
        sock.end();
        resolve(data.subarray(4).toString());
      });
  });
  const res = JSON.parse(response);
  if (res.error) throw Error(res.error);
  return res.result;
}
