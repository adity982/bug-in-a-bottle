#!/usr/bin/env node
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { CreateosSandboxClient } from "@nodeops-createos/sandbox";
import { freeze, open, verify } from "./bottle.mjs";
import { createLauncher } from "./launcher.mjs";

const USAGE = `Usage:
  bottle freeze <recipe.json>   run the test, stop at the crash, save the machine
  bottle verify <name>          restore a copy and check the debugger still answers
  bottle open <name> [minutes]  restore a copy and print its link (default 30, max 1440)
  bottle close <sandbox-id>     destroy an opened copy
  bottle delete <name>          delete a saved machine
  bottle launch [port]          serve permanent links at /b/<name> (default port 8080)`;

const [command, target, extra] = process.argv.slice(2);
const log = (message) => console.error(`- ${message}`);
const file = (name) => {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error(`Not a bottle name: ${name}`);
  return `bottles/${name}.json`;
};
const load = (name) => {
  if (!existsSync(file(name))) throw new Error(`No bottle called ${name}. Run freeze first.`);
  return JSON.parse(readFileSync(file(name), "utf8"));
};

async function main() {
  if (command !== "launch" && (!target || !["freeze", "verify", "open", "close", "delete"].includes(command))) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (existsSync(".env")) process.loadEnvFile(".env");
  if (!process.env.CREATEOS_SANDBOX_API_KEY) {
    throw new Error("CREATEOS_SANDBOX_API_KEY is not set. Copy .env.example to .env and add your key.");
  }
  const client = new CreateosSandboxClient();
  if (command === "launch") {
    const number = (name, fallback, max) => {
      const value = Number(process.env[name] ?? fallback);
      if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(`${name} must be a whole number from 1 to ${max}.`);
      return value;
    };
    const host = process.env.HOST ?? "127.0.0.1"; // set HOST=0.0.0.0 when deployed
    const port = Number(target ?? process.env.PORT ?? 8080);
    const minutes = number("BOTTLE_MINUTES", 10, 1440);
    if (minutes < 2) throw new Error("BOTTLE_MINUTES must be at least 2.");
    const server = createLauncher(client, {
      log, minutes,
      maxOpen: number("BOTTLE_MAX_OPEN", 1, 100),
      perDay: number("BOTTLE_PER_DAY", 8, 10_000),
      perVisitor: number("BOTTLE_PER_VISITOR", 3, 10_000),
      ipHeader: process.env.CLIENT_IP_HEADER,
    });
    server.on("error", (error) => { console.error(`Error: ${error.message}`); process.exitCode = 1; });
    server.listen(port, host, () => {
      for (const name of existsSync("bottles") ? readdirSync("bottles") : []) {
        console.log(`http://${host}:${server.address().port}/b/${name.replace(/\.json$/, "")}`);
      }
    });
  } else if (command === "freeze") {
    const recipe = JSON.parse(readFileSync(target, "utf8"));
    if (existsSync(file(recipe.name))) throw new Error(`${recipe.name} already exists. Delete it first.`);
    const bottle = await freeze(client, recipe, { log });
    mkdirSync("bottles", { recursive: true });
    writeFileSync(file(bottle.name), JSON.stringify(bottle, null, 2));
    console.log(`Frozen: ${bottle.name} (${bottle.snapshotId})`);
  } else if (command === "verify") {
    console.log(await verify(client, load(target), { log }));
  } else if (command === "open") {
    const minutes = extra === undefined ? 30 : Number(extra);
    if (!Number.isInteger(minutes) || minutes < 2 || minutes > 1440) throw new Error("Minutes must be a whole number from 2 to 1440.");
    const { sandbox, url } = await open(client, load(target), { minutes, log });
    console.log(`${url}\n\nAnyone with this link can use the machine for ${minutes} minutes.\nClose it early: bottle close ${sandbox.id}`);
  } else if (command === "close") {
    const sandbox = await client.getSandbox(target);
    if (sandbox.data.labels?.app !== "bug-in-a-bottle") throw new Error(`${target} was not opened by this tool.`);
    await sandbox.destroy();
    console.log("Closed.");
  } else {
    await client.snapshots.delete(load(target).snapshotId);
    rmSync(file(target));
    console.log("Deleted.");
  }
}

main().catch((error) => {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
});
