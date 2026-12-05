"""Starts Serena's MCP server over stdio for one project, calls one tool and prints its result, whether it was an error, the container's processes and the tool names Serena listed as JSON."""

import asyncio
import json
import os
import sys
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


def running_processes() -> list[dict[str, object]]:
    """Lists every process in the container with its executable, argument vector and the symlink-resolved absolute paths among its arguments."""
    processes: list[dict[str, object]] = []
    for entry in Path("/proc").glob("[0-9]*"):
        try:
            argv = (entry / "cmdline").read_bytes().decode(errors="replace").split("\0")[:-1]
            resolved = [os.path.realpath(arg) for arg in argv if arg.startswith("/")]
            processes.append({"exe": os.readlink(entry / "exe"), "argv": argv, "resolved": resolved})
        except OSError:
            continue
    return processes


async def call_tool(serena: str, project: str, tool: str, arguments: dict[str, object]) -> dict[str, object]:
    """Runs one tool call against a fresh Serena MCP server and returns its text result with the live process list."""
    context = os.environ.get("SERENA_CONTEXT")
    server = StdioServerParameters(
        command=serena,
        args=["start-mcp-server", "--project", project, "--agent-interface", "tools", *(["--context", context] if context else [])],
        env=dict(os.environ),
    )
    async with stdio_client(server) as (read, write):
        async with ClientSession(read, write) as session:
            await session.initialize()
            tools = [listed.name for listed in (await session.list_tools()).tools]
            result = await session.call_tool(tool, arguments)
            text = "".join(part.text for part in result.content if part.type == "text")
            return {"result": text, "isError": bool(result.is_error), "processes": running_processes(), "tools": tools}


if __name__ == "__main__":
    serena, project, tool, arguments, timeout = sys.argv[1:6]
    call = call_tool(serena, project, tool, json.loads(arguments))
    print(json.dumps(asyncio.run(asyncio.wait_for(call, timeout=float(timeout)))))
