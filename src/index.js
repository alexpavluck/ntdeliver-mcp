#!/usr/bin/env node

/**
 * NTDeliver MCP Server
 *
 * Transport modes (set via env):
 *   MCP_TRANSPORT=stdio   (default) — for Claude Desktop / Claude Code local use
 *   MCP_TRANSPORT=http    — for hosted deployment (Railway, Render, etc.)
 *   PORT                  — HTTP port (default 3000)
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import fetch from "node-fetch";
import express from "express";
import cors from "cors";

// ─── Config ─────────────────────────────────────────────────────────────────

const DATA_URL =
  "https://dashboards.securedatakit.com/public/question/226fda22-feae-4a29-ae30-77e892dda4c0.json";

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

const MILESTONE_COLUMNS = [
  "App Submitted Date",
  "App Approved Date",
  "PO Raised Date",
  "PO Issued Date",
  "PO Acknowledgment Date",
  "PO Packing Date",
  "Ship By Date",
  "Greenlight Requested Date",
  "Greenlight Approved Date",
  "Booking Requested Date",
  "Departure Date",
  "Actual Shipment Arrival Date",
  "Customs Clearance Completed Date",
  "Delivered Date",
  "Pod Received Date",
  "Pre Alert Sent Date",
  "MDA Date 1",
  "MDA Date 2",
];

const KEY_COLUMNS = [
  "po_number",
  "Drug",
  "Country",
  "Region",
  "donor",
  "year",
  "Mode of Shipment",
  "Quantity (in tabs)",
  "GL Required (bool)",
];

// ─── Data cache ──────────────────────────────────────────────────────────────

let cache = { rows: null, fetchedAt: null };

async function getData() {
  const now = Date.now();
  if (cache.rows && cache.fetchedAt && now - cache.fetchedAt < CACHE_TTL_MS) {
    return cache.rows;
  }
  const res = await fetch(DATA_URL);
  if (!res.ok) throw new Error(`Data fetch failed: ${res.status} ${res.statusText}`);
  const json = await res.json();
  const rows = Array.isArray(json) ? json : json?.data?.rows ?? [];
  cache = { rows, fetchedAt: now };
  return rows;
}

// ─── Utilities ───────────────────────────────────────────────────────────────

const norm = (v) => String(v ?? "").toLowerCase().trim();

function applyFilters(rows, filters = {}) {
  return rows.filter((r) =>
    Object.entries(filters).every(([field, value]) => {
      if (!value) return true;
      return norm(r[field] ?? "").includes(norm(value));
    })
  );
}

function distinct(rows, field) {
  return [...new Set(rows.map((r) => r[field]).filter(Boolean))].sort();
}

function pickColumns(row, cols) {
  const out = {};
  cols.forEach((c) => { if (c in row) out[c] = row[c]; });
  return out;
}

function milestoneProgress(row) {
  const completed = MILESTONE_COLUMNS.filter(
    (c) => row[c] !== null && row[c] !== undefined && row[c] !== ""
  );
  return {
    completed_count: completed.length,
    total_milestones: MILESTONE_COLUMNS.length,
    last_completed: completed[completed.length - 1] ?? null,
    next_pending: MILESTONE_COLUMNS.find(
      (c) => row[c] === null || row[c] === undefined || row[c] === ""
    ) ?? null,
  };
}

// ─── Tool handlers ───────────────────────────────────────────────────────────

async function tool_schema() {
  const rows = await getData();
  return {
    row_count: rows.length,
    cached_at: cache.fetchedAt ? new Date(cache.fetchedAt).toISOString() : null,
    key_columns: KEY_COLUMNS,
    milestone_columns: MILESTONE_COLUMNS,
    all_columns: Object.keys(rows[0] ?? {}),
    known_donors: ["GSK", "Eisai", "Merck USA", "Merck KGaA", "J&J"],
    known_drugs: ["ALB", "DEC", "IVM", "MEB", "PZQ", "TCZ"],
    known_regions: ["AFRO", "AMRO", "EMRO", "EURO", "SEARO", "WPRO"],
    sample_row: rows[0] ?? null,
  };
}

async function tool_list_pos({ country, donor, drug, region, year, mode_of_shipment, limit = 50 }) {
  const rows = await getData();
  const filtered = applyFilters(rows, {
    Country: country, donor, Drug: drug,
    Region: region, year, "Mode of Shipment": mode_of_shipment,
  });
  return {
    total_matching: filtered.length,
    returned: Math.min(filtered.length, limit),
    pos: filtered.slice(0, limit).map((r) => ({
      ...pickColumns(r, KEY_COLUMNS),
      milestone_progress: milestoneProgress(r),
    })),
  };
}

async function tool_get_po({ po_number }) {
  if (!po_number) throw new Error("po_number is required");
  const rows = await getData();
  const exact = rows.find((r) => norm(r.po_number) === norm(po_number));
  if (exact) {
    return { found: true, po: exact, milestone_progress: milestoneProgress(exact), milestones: pickColumns(exact, MILESTONE_COLUMNS) };
  }
  const partial = rows.filter((r) => norm(r.po_number ?? "").includes(norm(po_number)));
  if (partial.length === 0) return { found: false, po_number };
  if (partial.length === 1) return { found: true, po: partial[0], milestone_progress: milestoneProgress(partial[0]), milestones: pickColumns(partial[0], MILESTONE_COLUMNS) };
  return { found: true, multiple_matches: partial.length, pos: partial.slice(0, 10) };
}

async function tool_get_milestones({ po_number, country, donor, drug }) {
  const rows = await getData();
  const filtered = applyFilters(rows, { po_number, Country: country, donor, Drug: drug });
  if (filtered.length === 0) return { found: false };
  return {
    total_matching: filtered.length,
    returned: Math.min(filtered.length, 20),
    records: filtered.slice(0, 20).map((r) => ({
      ...pickColumns(r, ["po_number", "Country", "donor", "Drug", "year"]),
      milestones: pickColumns(r, MILESTONE_COLUMNS),
      progress: milestoneProgress(r),
    })),
  };
}

async function tool_milestone_completion({ donor, country, drug, region, year }) {
  const rows = await getData();
  const filtered = applyFilters(rows, { donor, Country: country, Drug: drug, Region: region, year });
  if (filtered.length === 0) return { found: false };
  const stats = MILESTONE_COLUMNS.map((col) => {
    const n = filtered.filter((r) => r[col] !== null && r[col] !== undefined && r[col] !== "").length;
    return { milestone: col, completed: n, total: filtered.length, pct: Math.round((n / filtered.length) * 100) };
  });
  return {
    filters: { donor, country, drug, region, year },
    total_pos: filtered.length,
    milestone_completion: stats,
    overall_completion_pct: Math.round(stats.reduce((s, x) => s + x.pct, 0) / stats.length),
  };
}

async function tool_summary_stats({ group_by = "donor" }) {
  const rows = await getData();
  const fieldMap = { donor: "donor", country: "Country", drug: "Drug", region: "Region", year: "year", mode: "Mode of Shipment" };
  const field = fieldMap[group_by.toLowerCase()] ?? group_by;
  const groups = {};
  let totalQty = 0;
  for (const r of rows) {
    const key = r[field] ?? "Unknown";
    if (!groups[key]) groups[key] = { count: 0, quantity: 0, countries: new Set(), drugs: new Set() };
    groups[key].count++;
    groups[key].quantity += r["Quantity (in tabs)"] ?? 0;
    if (r.Country) groups[key].countries.add(r.Country);
    if (r.Drug) groups[key].drugs.add(r.Drug);
    totalQty += r["Quantity (in tabs)"] ?? 0;
  }
  return {
    total_pos: rows.length,
    total_quantity_tabs: totalQty,
    group_by: field,
    summary: Object.entries(groups)
      .sort((a, b) => b[1].count - a[1].count)
      .map(([key, v]) => ({ [field]: key, po_count: v.count, total_tabs: v.quantity, countries: [...v.countries].sort(), drugs: [...v.drugs].sort() })),
  };
}

async function tool_list_values({ field }) {
  if (!field) throw new Error("field is required");
  const rows = await getData();
  return { field, distinct_values: distinct(rows, field), count: distinct(rows, field).length };
}

async function tool_days_to_mda({ donor, country, drug, year, max_days }) {
  const rows = await getData();
  const filtered = applyFilters(rows, { donor, Country: country, Drug: drug, year });
  const withMda = filtered.filter((r) => {
    const d = r["Days Until MDA"];
    if (d === null || d === undefined) return false;
    if (max_days !== undefined) return d <= Number(max_days);
    return true;
  });
  withMda.sort((a, b) => (a["Days Until MDA"] ?? 9999) - (b["Days Until MDA"] ?? 9999));
  return {
    total_matching: withMda.length,
    returned: Math.min(withMda.length, 50),
    pos: withMda.slice(0, 50).map((r) => ({
      po_number: r.po_number, Country: r.Country, Drug: r.Drug, donor: r.donor, year: r.year,
      days_until_mda: r["Days Until MDA"], planned_mda: r["Planned MDA"],
      delivered_date: r["Delivered Date"],
    })),
  };
}

// ─── Tool definitions ─────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: "ntd_schema",
    description: "Returns column names, row count, milestone column list, known filter values, and a sample row. Call this first.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "ntd_list_pos",
    description: "List POs with optional filters. Returns key fields and milestone progress per PO. Donors: GSK, Eisai, Merck USA, Merck KGaA, J&J. Drugs: ALB, DEC, IVM, MEB, PZQ, TCZ. Regions: AFRO, AMRO, EMRO, EURO, SEARO, WPRO.",
    inputSchema: {
      type: "object",
      properties: {
        country: { type: "string", description: "Country name (partial match)" },
        donor: { type: "string", description: "Donor name" },
        drug: { type: "string", description: "Drug code: ALB, DEC, IVM, MEB, PZQ, TCZ" },
        region: { type: "string", description: "WHO region" },
        year: { type: "string", description: "Year (2014–2027)" },
        mode_of_shipment: { type: "string", description: "Air or Sea" },
        limit: { type: "number", description: "Max rows (default 50)" },
      },
    },
  },
  {
    name: "ntd_get_po",
    description: "Get full details and all milestone dates for a single PO by PO number.",
    inputSchema: {
      type: "object",
      properties: { po_number: { type: "string" } },
      required: ["po_number"],
    },
  },
  {
    name: "ntd_get_milestones",
    description: "Return milestone dates and progress for matching POs. Filter by PO number, country, donor, or drug.",
    inputSchema: {
      type: "object",
      properties: {
        po_number: { type: "string" },
        country: { type: "string" },
        donor: { type: "string" },
        drug: { type: "string" },
      },
    },
  },
  {
    name: "ntd_milestone_completion",
    description: "Aggregate milestone completion rates (% of POs with each milestone recorded). Filter by donor, country, drug, region, year.",
    inputSchema: {
      type: "object",
      properties: {
        donor: { type: "string" },
        country: { type: "string" },
        drug: { type: "string" },
        region: { type: "string" },
        year: { type: "string" },
      },
    },
  },
  {
    name: "ntd_summary_stats",
    description: "PO counts and total tablet quantities grouped by a field. group_by: donor | country | drug | region | year | mode.",
    inputSchema: {
      type: "object",
      properties: { group_by: { type: "string", description: "donor | country | drug | region | year | mode (default: donor)" } },
    },
  },
  {
    name: "ntd_list_values",
    description: "All distinct values for any column. Useful for discovering valid filter values.",
    inputSchema: {
      type: "object",
      properties: { field: { type: "string", description: "Column name e.g. Country, donor, Drug, year" } },
      required: ["field"],
    },
  },
  {
    name: "ntd_days_to_mda",
    description: "Find POs sorted by days until planned MDA. Optionally filter and/or limit by a maximum day threshold.",
    inputSchema: {
      type: "object",
      properties: {
        donor: { type: "string" },
        country: { type: "string" },
        drug: { type: "string" },
        year: { type: "string" },
        max_days: { type: "number", description: "Only return POs where days_until_mda <= this value" },
      },
    },
  },
];

// ─── Server factory ───────────────────────────────────────────────────────────

function createServer() {
  const server = new Server(
    { name: "ntdeliver-mcp", version: "2.0.0" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: args } = req.params;
    try {
      let result;
      switch (name) {
        case "ntd_schema":               result = await tool_schema(); break;
        case "ntd_list_pos":             result = await tool_list_pos(args ?? {}); break;
        case "ntd_get_po":               result = await tool_get_po(args ?? {}); break;
        case "ntd_get_milestones":       result = await tool_get_milestones(args ?? {}); break;
        case "ntd_milestone_completion": result = await tool_milestone_completion(args ?? {}); break;
        case "ntd_summary_stats":        result = await tool_summary_stats(args ?? {}); break;
        case "ntd_list_values":          result = await tool_list_values(args ?? {}); break;
        case "ntd_days_to_mda":          result = await tool_days_to_mda(args ?? {}); break;
        default: throw new Error(`Unknown tool: ${name}`);
      }
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    } catch (err) {
      return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
    }
  });

  return server;
}

// ─── HTTP / SSE transport ─────────────────────────────────────────────────────

async function startHttp() {
  const app = express();
  app.use(cors());
  app.use(express.json());

  app.get("/health", (_req, res) =>
    res.json({ status: "ok", server: "ntdeliver-mcp", version: "2.0.0" })
  );

  // Each SSE connection gets its own MCP server instance
  const transports = new Map();

  app.get("/sse", async (req, res) => {
    const server = createServer();
    const transport = new SSEServerTransport("/message", res);
    transports.set(transport.sessionId, transport);
    res.on("close", () => transports.delete(transport.sessionId));
    await server.connect(transport);
    console.error(`[${new Date().toISOString()}] Client connected (${transport.sessionId})`);
  });

  app.post("/message", async (req, res) => {
    const sessionId = req.query.sessionId;
    const transport = transports.get(sessionId);
    if (!transport) return res.status(404).json({ error: "Session not found" });
    await transport.handlePostMessage(req, res);
  });

  const port = process.env.PORT || 3000;
  app.listen(port, () => {
    console.error(`NTDeliver MCP server (HTTP/SSE) listening on port ${port}`);
    console.error(`Health: http://localhost:${port}/health`);
    console.error(`MCP SSE: http://localhost:${port}/sse`);
  });
}

// ─── stdio transport ──────────────────────────────────────────────────────────

async function startStdio() {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("NTDeliver MCP server (stdio) running");
}

// ─── Entry point ─────────────────────────────────────────────────────────────

const mode = (process.env.MCP_TRANSPORT ?? "stdio").toLowerCase();
if (mode === "http") startHttp();
else startStdio();
