/**
 * Builds an McpServer for one request: the endpoint is stateless in both
 * protocol eras, so a fresh server per request is the simplest correct model
 * on a host that restarts.
 */
import { McpServer, type CallToolResult } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { errorSummary } from '../log.js';
import { VERSION } from '../version.js';
import { PrimError } from '../prim/client.js';
import { errorResult, fitResult, ToolInputError, type ToolContext, type ToolDefinition } from './registry.js';

export function serverInstructions(ctx: ToolContext): string {
  const home = ctx.config.homeStop ? ` The user's home station is ${ctx.config.homeStop}${ctx.config.homeLine ? ` (${ctx.config.homeLine})` : ''}: tools use it when no station or line is given.` : '';
  return [
    `${ctx.config.serverName}: live public transport in Île-de-France (RER, Transilien, métro, tram, bus) from Île-de-France Mobilités (PRIM).${home}`,
    'next_departures for the next trains at a station, line_status for disruptions on a line, station_status for closures and lifts at a station, journey for itineraries, planned_works for works on given dates. Station and line names can be passed as the user says them; find_stop is only needed to check which station is meant.',
    'Answers are short French text meant to be read aloud: keep station names as they are, times are Europe/Paris. Summarise for the user rather than reading every line.',
    'When a tool says the PRIM quota is used up or the key is refused, tell the user; do not retry in a loop.',
  ].join(' ');
}

export async function runTool(def: ToolDefinition, args: unknown, ctx: ToolContext): Promise<CallToolResult> {
  const started = Date.now();
  try {
    const result = await def.handler(args as never, ctx);
    ctx.log.info('tool ok', { tool: def.name, ms: Date.now() - started });
    return result;
  } catch (err) {
    if (err instanceof ToolInputError || err instanceof PrimError) {
      ctx.log.info('tool refused', { tool: def.name, ms: Date.now() - started, error: err instanceof PrimError ? `prim:${err.kind}` : err.name });
      return errorResult(err.message);
    }
    if (err instanceof z.ZodError) {
      return errorResult(`Invalid arguments for ${def.name}: ${err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    }
    ctx.log.error('tool crashed', { tool: def.name, ms: Date.now() - started, error: errorSummary(err) });
    return errorResult(`${def.name} a échoué : ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function createMcpServer(ctx: ToolContext, tools: ToolDefinition[]): McpServer {
  const server = new McpServer(
    { name: 'idfm-connector', title: ctx.config.serverName, version: VERSION, websiteUrl: ctx.config.sourceUrl },
    { capabilities: { tools: {} }, instructions: serverInstructions(ctx) },
  );
  for (const def of tools) {
    if (def.enabled && !def.enabled(ctx.config)) continue;
    server.registerTool(
      def.name,
      {
        title: def.title,
        description: def.description,
        inputSchema: z.object(def.inputSchema),
        annotations: { openWorldHint: true, ...def.annotations },
      },
      (async (args: unknown) => fitResult(await runTool(def as ToolDefinition, args, ctx))) as never,
    );
  }
  return server;
}
