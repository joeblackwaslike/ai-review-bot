"""Starts Serena's MCP server over stdio for one project and prints a find_symbol result as JSON."""

import asyncio
import json
import os
import sys

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


async def find_symbol(serena: str, project: str, name: str) -> str:
    server = StdioServerParameters(
        command=serena,
        args=["start-mcp-server", "--project", project, "--agent-interface", "tools"],
        env=dict(os.environ),
    )
    async with stdio_client(server) as (read, write):
        async with ClientSession(read, write) as session:
            await session.initialize()
            result = await session.call_tool("find_symbol", {"name_path_pattern": name})
            return "".join(part.text for part in result.content if part.type == "text")


if __name__ == "__main__":
    print(json.dumps({"result": asyncio.run(find_symbol(*sys.argv[1:4]))}))
