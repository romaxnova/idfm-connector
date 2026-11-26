import type { ToolDefinition } from '../registry.js';
import { journey } from './journey.js';
import { lineStatus, plannedWorks } from './lines.js';
import { stationStatus } from './station.js';
import { findStop, nextDepartures } from './stops.js';

export const allTools = [nextDepartures, lineStatus, stationStatus, journey, plannedWorks, findStop] as unknown as ToolDefinition[];
