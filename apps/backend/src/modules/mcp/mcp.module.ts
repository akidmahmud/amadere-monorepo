import { Module } from '@nestjs/common';
import { McpController } from './mcp.controller';
import { McpToolsService } from './mcp.tools';

/** Read-only MCP server for Claude / ChatGPT. See MCP-GUIDE.md at the project root. */
@Module({
  controllers: [McpController],
  providers: [McpToolsService],
})
export class McpModule {}
