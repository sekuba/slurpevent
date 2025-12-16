#!/usr/bin/env node

// Minimal event fetcher/decoder for EVM RPCs using ethers v6.
// Input: event signature, optional contract, block range, filters, batch size, CSV output.
// Usage example:
//   node slurp.js --rpc https://rpc.example --event "event OwnershipTransferred(address indexed previousOwner, address indexed newOwner)" \
//     --address 0x1234... --from 19000000 --to 19100000 --filter "previousOwner!=0x0,newOwner=0xabcd" --csv out.csv
//   node slurp.js --event "event BusRode(uint32 dstEid, uint72 ticketId, uint80 fare, bytes passenger)" --filter "WHERE dstEid = 30110" --batch 5000

const fs = require("fs");
const { Interface, Fragment, JsonRpcProvider, toBigInt } = require("ethers");

function loadDotenv() {
  const path = ".env";
  if (!fs.existsSync(path)) return;
  const content = fs.readFileSync(path, "utf8");
  for (const line of content.split(/\r?\n/)) {
    if (!line || line.trim().startsWith("#")) continue;
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let [, key, val] = m;
    // strip surrounding quotes
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

function chainEnvKey(name) {
  return `${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_RPC_URL`;
}

function parseBigIntArg(raw, label) {
  try {
    return BigInt(raw);
  } catch (e) {
    throw new Error(`Invalid ${label} value (expecting integer): ${raw}`);
  }
}

function parseArgs(argv) {
  const opts = { filters: [] };
  const next = (i, name) => {
    if (i + 1 >= argv.length) throw new Error(`Missing value for ${name}`);
    return argv[i + 1];
  };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--event" || arg === "-e") {
      opts.event = next(i, arg);
      i++;
    } else if (arg === "--address" || arg === "-a") {
      opts.address = next(i, arg);
      i++;
    } else if (arg === "--from" || arg === "-f") {
      opts.from = parseBigIntArg(next(i, arg), "--from");
      i++;
    } else if (arg === "--to" || arg === "-t") {
      opts.to = parseBigIntArg(next(i, arg), "--to");
      i++;
    } else if (arg === "--rpc" || arg === "-r") {
      opts.rpc = next(i, arg);
      i++;
    } else if (arg === "--chain" || arg === "-c") {
      opts.chain = next(i, arg);
      i++;
    } else if (arg === "--filter" || arg === "--where") {
      opts.filters.push(next(i, arg));
      i++;
    } else if (arg === "--batch" || arg === "-b") {
      opts.batch = parseBigIntArg(next(i, arg), "--batch");
      i++;
    } else if (arg === "--csv") {
      opts.csv = next(i, arg);
      i++;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function printHelp() {
  const msg = `Usage: node slurp.js --event "event Foo(uint256 bar, address indexed baz)" [options]\n\n` +
    `Required:\n` +
    `  --event, -e   Event signature string ("event Name(...)")\n\n` +
    `Options:\n` +
    `  --rpc, -r     RPC URL (overrides env)\n` +
    `  --chain,-c    Chain name for env lookup {CHAIN}_RPC_URL (default ethereum => ETHEREUM_RPC_URL)\n` +
    `  --address,-a  Contract address filter (omit to match all addresses for topic0)\n` +
    `  --from,-f     Start block (default 0)\n` +
    `  --to,-t       End block (default latest)\n` +
    `  --batch,-b    Max block span per getLogs request (default unlimited)\n` +
    `  --filter      WHERE-like filters, comma/AND separated, e.g. "dstEid = 30110, fare>1000"\n` +
    `  --csv         Output decoded rows to a CSV file\n` +
    `  --help,-h     Show this message\n\n` +
    `Env lookup order: --rpc > {CHAIN}_RPC_URL (from .env or env) > RPC_URL.\n` +
    `Filter ops: = != > < >= <= ; comparisons on addresses/bytes only support =/!=. Multiple --filter are merged.`;
  console.log(msg);
}

function parseFragment(evt) {
  try {
    return Fragment.from(evt.trim());
  } catch (err) {
    throw new Error(`Failed to parse event signature: ${err.message}`);
  }
}

function normalizeFilters(filterStrings) {
  const clauses = [];
  const splitters = /,(?=(?:[^\"]*\"[^\"]*\")*[^\"]*$)/; // split on commas not inside quotes
  for (const raw of filterStrings) {
    const cleaned = raw.replace(/^\s*where\s+/i, "").trim();
    if (!cleaned) continue;
    const pieces = cleaned.split(splitters).flatMap((p) => p.split(/\band\b/i));
    for (const piece of pieces) {
      const m = piece.trim().match(/^([A-Za-z0-9_]+)\s*(=|!=|>=|<=|>|<)\s*(.+)$/);
      if (!m) throw new Error(`Cannot parse filter: ${piece.trim()}`);
      const [, field, op, value] = m;
      clauses.push({ field, op, rawValue: value.trim() });
    }
  }
  return clauses;
}

function coerceValue(raw, sample) {
  if (typeof sample === "bigint") return toBigInt(raw);
  if (typeof sample === "number") return Number(raw);
  if (typeof sample === "boolean") return raw === "true" || raw === "1";
  if (sample && sample.type === "BigNumber") return toBigInt(raw);
  // addresses/bytes/strings fall back to lowercased string compare
  return String(raw).toLowerCase();
}

function compare(actual, expected, op) {
  if (typeof actual === "bigint" && typeof expected === "bigint") {
    if (op === "=") return actual === expected;
    if (op === "!=") return actual !== expected;
    if (op === ">") return actual > expected;
    if (op === "<") return actual < expected;
    if (op === ">=") return actual >= expected;
    if (op === "<=") return actual <= expected;
  }
  // non-numeric ops restricted to equality
  if (op === "=") return actual === expected;
  if (op === "!=") return actual !== expected;
  throw new Error(`Operator ${op} not supported for non-numeric values`);
}

function stringifyArg(val) {
  if (typeof val === "bigint") return val.toString();
  if (Array.isArray(val)) return `[${val.map(stringifyArg).join(", ")}]`;
  if (val && typeof val === "object" && "hash" in val && "data" in val) return JSON.stringify(val);
  return String(val);
}

async function fetchLogs(provider, baseFilter, fromBlock, toBlock, batch) {
  const logs = [];
  const start = fromBlock ?? 0n;
  const latest = toBlock ?? BigInt(await provider.getBlockNumber());
  if (start > latest) throw new Error("from block is greater than to block");
  const step = batch && batch > 0n ? batch : latest - start + 1n;
  let cursor = start;
  while (cursor <= latest) {
    const upper = cursor + step - 1n > latest ? latest : cursor + step - 1n;
    const partial = await provider.getLogs({ ...baseFilter, fromBlock: cursor, toBlock: upper });
    logs.push(...partial);
    cursor = upper + 1n;
  }
  return logs;
}

async function hydrateTimestamps(provider, logs) {
  const uniqueBlocks = [...new Set(logs.map((l) => l.blockNumber.toString()))];
  const blocks = await Promise.all(uniqueBlocks.map((bn) => provider.getBlock(Number(bn))));
  const map = new Map();
  for (const blk of blocks) map.set(BigInt(blk.number), Number(blk.timestamp));
  return map;
}

function applyFilters(decodedRow, fragment, clauses) {
  if (!clauses.length) return true;
  for (const clause of clauses) {
    const idx = fragment.inputs.findIndex((i) => i.name === clause.field);
    if (idx === -1) throw new Error(`Filter references unknown field "${clause.field}"`);
    const actual = decodedRow[idx];
    const expected = coerceValue(clause.rawValue, actual);
    const lhs = typeof actual === "string" ? actual.toLowerCase() : actual;
    const rhs = expected;
    if (!compare(lhs, rhs, clause.op)) return false;
  }
  return true;
}

function toCSV(rows, header) {
  const escape = (v) => {
    const s = String(v ?? "");
    if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };
  return [header.map(escape).join(","), ...rows.map((r) => r.map(escape).join(","))].join("\n");
}

async function main() {
  loadDotenv();
  const args = parseArgs(process.argv);
  if (args.help) {
    printHelp();
    process.exit(0);
  }
  if (!args.event) {
    printHelp();
    process.exit(1);
  }

  const chainName = args.chain || "ethereum";
  const chainKey = chainEnvKey(chainName);
  const rpcUrl = args.rpc || process.env[chainKey] || process.env.RPC_URL;
  if (!rpcUrl) throw new Error(`Provide --rpc or set ${chainKey} (or RPC_URL) in env/.env`);

  if (args.address && !/^0x[0-9a-fA-F]{40}$/.test(args.address)) {
    throw new Error(`Invalid contract address: ${args.address}`);
  }

  const fragment = parseFragment(args.event);
  const iface = new Interface([fragment]);
  const topic0 = fragment.topicHash || iface.getEvent(fragment.format()).topicHash;
  const filters = normalizeFilters(args.filters);

  const provider = new JsonRpcProvider(rpcUrl);
  const baseFilter = { topics: [topic0] };
  if (args.address) baseFilter.address = args.address;

  console.error(`Fetching logs for ${fragment.name} on ${chainName} (env key ${chainKey}) topic ${topic0}${args.address ? ` at ${args.address}` : " (any address)"}`);
  const logs = await fetchLogs(provider, baseFilter, args.from, args.to, args.batch);
  if (!logs.length) {
    console.log("No logs found");
    return;
  }

  const blockTimes = await hydrateTimestamps(provider, logs);
  const rows = [];
  for (const log of logs) {
    let decoded;
    try {
      decoded = iface.decodeEventLog(fragment, log.data, log.topics);
    } catch (e) {
      console.error(`Failed to decode log at block ${log.blockNumber} tx ${log.transactionHash}: ${e.message}`);
      continue;
    }
    const ok = applyFilters(decoded, fragment, filters);
    if (!ok) continue;
    const timestamp = blockTimes.get(BigInt(log.blockNumber)) ?? null;
    rows.push({
      timestamp,
      blockNumber: Number(log.blockNumber),
      txHash: log.transactionHash,
      address: log.address,
      args: fragment.inputs.map((input, idx) => ({ name: input.name || idx, value: decoded[idx] })),
    });
  }

  rows.sort((a, b) => {
    if (a.timestamp !== b.timestamp) return (a.timestamp ?? 0) - (b.timestamp ?? 0);
    return a.blockNumber - b.blockNumber;
  });

  const tableRows = rows.map((r) => {
    const argStr = r.args.map((a) => `${a.name}=${stringifyArg(a.value)}`).join(" | ");
    const ts = r.timestamp ? new Date(r.timestamp * 1000).toISOString() : "";
    return { time: ts, block: r.blockNumber, tx: r.txHash, contract: r.address, args: argStr };
  });

  console.table(tableRows);

  if (args.csv) {
    const header = ["timestamp", "block", "txHash", "contract", ...fragment.inputs.map((i) => i.name || "")] ;
    const dataRows = rows.map((r) => {
      const argVals = r.args.map((a) => stringifyArg(a.value));
      return [r.timestamp ? new Date(r.timestamp * 1000).toISOString() : "", r.blockNumber, r.txHash, r.address, ...argVals];
    });
    fs.writeFileSync(args.csv, toCSV(dataRows, header));
    console.error(`Wrote CSV to ${args.csv}`);
  }
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
