/**
 * Makes `native/src/gen`: Blood types for KiCad's API, from the protos of the very KiCad that will answer.
 *   bun experiments/blood-kicad/gen.ts --kicad <folder with kicad-cli and KICAD_COMMIT> --bproto <built bproto>
 * Build bproto from Blood's own source: `blood build --release -o bproto` in `apps/bproto`.
 * `google/protobuf/any.proto` and `field_mask.proto` come from `--google`, an installed protobuf's include folder.
 */
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { $ } from "bun";

const { values } = parseArgs({ options: { kicad: { type: "string" }, bproto: { type: "string" }, google: { type: "string", default: "/opt/homebrew/include" } } });
if (!values.kicad || !values.bproto) throw new Error("Pass --kicad and --bproto");
const commit = (await readFile(join(values.kicad, "KICAD_COMMIT"), "utf8")).trim();
const out = join(import.meta.dir, "native/src/gen");
const work = await mkdtemp(join(tmpdir(), "fabkicad-gen-"));
try {
  const src = join(work, "kicad");
  await $`git clone --quiet --filter=blob:none --no-checkout https://github.com/fabPlane/kicad.git ${src}`;
  await $`git -C ${src} sparse-checkout set api/proto`;
  await $`git -C ${src} checkout --quiet ${commit}`;
  const protos = join(src, "api/proto");
  // bproto does not carry Google's own types.
  await mkdir(join(protos, "google/protobuf"), { recursive: true });
  for (const name of ["any", "field_mask"]) await cp(join(values.google, `google/protobuf/${name}.proto`), join(protos, `google/protobuf/${name}.proto`));
  const files = [...new Bun.Glob("**/*.proto").scanSync(protos)].sort();
  await rm(out, { recursive: true, force: true });
  await $`${resolve(values.bproto)} generate --out ${out} --proto-path . ${files}`.cwd(protos);
  console.log(`${files.length} protos of KiCad ${commit.slice(0, 8)} -> ${out}`);
} finally {
  await rm(work, { recursive: true, force: true });
}
