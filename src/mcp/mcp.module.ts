import { Module } from '@nestjs/common';
import { AlarmsModule } from '../alarms/alarms.module';
import { IngestionModule } from '../ingestion/ingestion.module';
import { MeasurementsModule } from '../measurements/measurements.module';
import { TagsModule } from '../tags/tags.module';
import { McpController } from './mcp.controller';

/** Servidor MCP somente leitura para assistentes de IA (ver talos-mcp-server.ts). */
@Module({
  imports: [TagsModule, MeasurementsModule, AlarmsModule, IngestionModule],
  controllers: [McpController],
})
export class McpModule {}
