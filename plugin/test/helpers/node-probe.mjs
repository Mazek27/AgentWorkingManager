// The Node side of client-probe.mjs: `node node-probe.mjs <module> <function> <json args>`, same output as the Rust
// probe (crates/awm-client/examples/probe). `null` in an argument list stays null.
const [module, name, args = '[]'] = process.argv.slice(2);
process.argv.length = 2;
const mod = await import(new URL(`../../hooks/scripts/${module}`, import.meta.url));
let out;
try {
  out = { value: await mod[name](...JSON.parse(args)) };
} catch (err) {
  out = { error: err.message };
}
process.stdout.write(`${JSON.stringify(out)}\n`);
