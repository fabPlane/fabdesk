import { realpath } from "node:fs/promises";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Both modes start from the generated project entry and run the same two-net design.
export async function exerciseDesign({ runtime, config, cwd, env, cli, project, setup }) {
  const client = new Client({ name: runtime + "-design", version: "1" });
  const transport = new StdioClientTransport({
    ...config.mcpServers.fabplane,
    cwd, env, stderr: "pipe",
  });
  transport.stderr?.resume();
  async function call(name, args = {}) {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 });
    assert(!result.isError, JSON.stringify(result.content));
    return result.structuredContent;
  }
  try {
    await client.connect(transport);
    if (setup) {
      const names = async () => (await client.listTools()).tools.map(tool => tool.name);
      assert((await names()).includes(setup.name));
      if (setup.name === "project_import_copy") {
        assert(!(await names()).includes("circuit_build"));
      } else {
        // Empty-folder edit setup exposes design tools up front for caching clients (#186),
        // but rejects writes before project_create runs.
        assert((await names()).includes("circuit_build"));
        const pre = await client.callTool({ name: "circuit_build", arguments: { showSchema: true } });
        assert(pre.isError, "circuit_build must be blocked before project_create");
      }
      await call(setup.name, setup.args);
      assert((await names()).includes("circuit_build"));
    }
    const status = await call("fabplane_status");
    assert.equal(status.runtime, runtime);
    assert.equal(status.access, "edit");
    assert.equal(status.capabilities.kicadCli.path, cli);
    assert.equal(await realpath(status.project.dir), await realpath(project));
    if (runtime === "standalone") assert.equal(status.capabilities.routers.freerouting.state, "on_demand");
    for (const [kind, query, id] of [
      ["symbol", "Device:R", "Device:R"],
      ["footprint", "R_0603_1608Metric", "Resistor_SMD:R_0603_1608Metric"],
    ]) {
      const { hits } = await call("parts_search", { kind, query });
      assert(hits.some(hit => hit.libId === id), id);
    }
    const { example } = await call("circuit_build", { showSchema: true });
    example.netlist.components.push({ ...example.netlist.components[0], ref: "R2" });
    example.netlist.nets = ["1", "2"].map(pin => ({
      name: "SIG" + pin, nodes: ["R1", "R2"].map(ref => ({ ref, pin })),
    }));
    await call("circuit_build", { source: example });
    const placed = await call("pcb_inspect", { kinds: ["components"] });
    await call("pcb_place", {
      expectedSourceSha256: placed.savedRevision,
      placements: [
        { reference: "R1", position: { x: 10, y: 10 } },
        { reference: "R2", position: { x: 20, y: 10 } },
      ],
    });
    const pcb = await call("pcb_inspect", { kinds: ["components", "pads"] });
    assert.equal(pcb.reader, "bridge");
    assert.equal(pcb.results.components.total, 2);
    assert.equal(pcb.results.pads.total, 4);
    assert.equal((await call("fabplane_status")).capabilities.routers.freerouting.ready, true);
    const check = () => call("board_check", { drc: true, erc: true });
    const before = await check();
    assert.equal(before.drc.counts.unconnected, 2);
    await call("board_route", { router: "freerouting", adopt: "if_better", freeroutingPasses: 12, timeoutSeconds: 120 });
    const after = await check();
    assert.equal(after.drc.counts.unconnected, 0);
    assert.equal(after.drc.counts.errors, 0);
    assert.equal(after.erc.counts.errors, 0);
    console.log({ runtime, drc: after.drc.counts, erc: after.erc.counts });
  } finally {
    await client.close();
  }
}
