import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const cli = resolve(import.meta.dir, "../../target/debug/rowbin");

export async function until<T>(read: () => Promise<T>, done: (item: T) => boolean, timeout = 9000) {
  const end = Date.now() + timeout;
  let item: T;
  do {
    item = await read();
    if (done(item)) return item;
    await Bun.sleep(25);
  } while (Date.now() < end);
  throw Error(`Timed out after ${timeout} ms · ${JSON.stringify(item).slice(0, 500)}`);
}

export async function workspace(extraEnv?: Record<string, string>) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "rowbin-unit-"));
  const env = { PATH: "/usr/bin:/bin", HOME: home, ROWBIN_HOME: home, TMPDIR: home, ...extraEnv };
  const spawn = () => Bun.spawn([cli, "service"], { env, stdout: "ignore", stderr: "inherit" });
  let service = spawn();
  const wait = async () => until(async () => existsSync(join(home, "workspace-v10.sock")), Boolean);
  await wait();
  async function exec(args: string[], input?: unknown) {
    const child = Bun.spawn([cli, ...args], {
      env,
      stdin: input === undefined ? "ignore" : new Blob([JSON.stringify(input)]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [output, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { output, err, code };
  }
  async function run(...args: string[]) {
    const { output, err, code } = await exec(["--json", ...args]);
    if (code) throw Error(`${args[0]} (${code}) · ${output || err}`);
    return JSON.parse(output);
  }
  async function configure(kind: string, config: unknown[]) {
    const result = await exec(["--json", "configure", kind, "--from", "-"], config);
    if (result.code) throw Error(result.output || result.err);
  }
  return {
    home,
    env,
    exec,
    run,
    configure,
    file: (name: string, text: string) => {
      const file = join(home, name);
      writeFileSync(file, text);
      return file;
    },
    status: (id: string, state: string) =>
      until(
        () => run("job", id),
        (x) => x.status === state,
      ),
    restart: async () => {
      service.kill();
      await service.exited;
      service = spawn();
      await wait();
      await until(() => run("health").catch(() => null), Boolean);
    },
    async [Symbol.asyncDispose]() {
      service.kill();
      await service.exited;
      rmSync(home, { recursive: true, force: true });
    },
  };
}

export function endpoint(generate: (prompt: string, model: string) => string | Promise<string>) {
  const prompts: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/v1/models") return Response.json({ data: [{ id: "unit" }] });
      if (path !== "/v1/chat/completions") return new Response("", { status: 404 });
      const body = (await request.json()) as {
        model: string;
        stream: boolean;
        messages: [{ content: string }];
      };
      const prompt = body.messages[0].content;
      prompts.push(prompt);
      const content = await generate(prompt, body.model);
      if (!body.stream) return Response.json({ choices: [{ message: { content } }] });
      const packets = [content.slice(0, 11), content.slice(11)].map((part) => ({
        choices: [{ delta: { content: part } }],
      }));
      return new Response(
        `: ping\r\n${packets.map((p) => `data: ${JSON.stringify(p)}\r\n\r\n`).join("")}data: [DONE]\r\n\r\n`,
        { headers: { "Content-Type": "text/event-stream" } },
      );
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    prompts,
    [Symbol.dispose]: () => {
      void server.stop(true);
    },
  };
}
