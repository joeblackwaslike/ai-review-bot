"""Starts Serena's MCP server over stdio for one project, calls one tool and prints its result and the container's processes as JSON."""

import asyncio
import json
import os
import sys
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


def running_processes() -> list[dict[str, object]]:
    """Lists every process in the container with its executable and argument vector."""
    processes = []
    for entry in Path("/proc").glob("[0-9]*"):
        try:
            argv = (entry / "cmdline").read_bytes().decode().split("\0")[:-1]
            processes.append({"exe": os.readlink(entry / "exe"), "argv": argv})
        except OSError:
            continue
    return processes


async def call_tool(serena: str, project: str, tool: str, arguments: dict[str, object]) -> dict[str, object]:
    server = StdioServerParameters(
        command=serena,
        args=["start-mcp-server", "--project", project, "--agent-interface", "tools"],
        env=dict(os.environ),
    )
    async with stdio_client(server) as (read, write):
        async with ClientSession(read, write) as session:
            await session.initialize()
            result = await session.call_tool(tool, arguments)
            text = "".join(part.text for part in result.content if part.type == "text")
            return {"result": text, "processes": running_processes()}


if __name__ == "__main__":
    serena, project, tool, arguments = sys.argv[1:5]
    print(json.dumps(asyncio.run(call_tool(serena, project, tool, json.loads(arguments)))))
