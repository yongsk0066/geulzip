import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const fixture = fileURLToPath(
  new URL(
    "../engine/rust/target/release/examples/fixture" + (process.platform === "win32" ? ".exe" : ""),
    import.meta.url,
  ),
);
export function writeFixture(output, weight = 400) {
  execFileSync(fixture, [output, String(weight)]);
}
