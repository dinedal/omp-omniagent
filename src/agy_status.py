"""Read only the bound AGY pane. Omnigent's event reader can lag a resumed CLI."""
import json
import sys
from pathlib import Path

from omnigent.harnesses.antigravity_native import bridge, rpc


def inspect(session, external, key, mode):
    info = bridge.read_tmux_info(bridge.bridge_dir_for_bridge_id(session))
    if not info:
        return
    port = rpc.resolve_pane_agy_rpc_port(Path(info["socket_path"]), info["tmux_target"])
    if not port:
        return
    summary = rpc.get_all_cascade_trajectories(port)["trajectorySummaries"].get(external)
    if not summary or not summary.get("status"):
        return
    if summary["status"] != "CASCADE_RUN_STATUS_IDLE":
        return {"idle": False}
    steps = rpc.get_trajectory_steps(port, external)
    if not steps or len(steps) != summary.get("stepCount"):
        return
    # Match the opaque turn receipt, never expose prompts, thinking or tool results.
    prompt = f"OMP coding task {key[:10]}: call omp__brief for instructions."
    inputs = [s["userInput"].get("userResponse") for s in steps if s.get("type") == "CORTEX_STEP_TYPE_USER_INPUT"]
    if not any(text in (prompt, "/plan " + prompt) for text in inputs):
        return
    result = {"idle": True, "otherInput": inputs[-1] not in (prompt, "/plan " + prompt)}
    last = steps[-1]
    if last.get("type") == "CORTEX_STEP_TYPE_PLANNER_RESPONSE" and last.get("status") == "CORTEX_STEP_STATUS_DONE":
        planner = last.get("plannerResponse", {})
        answer = planner.get("modifiedResponse") or planner.get("response")
        if isinstance(answer, str) and answer and not planner.get("toolCalls"):
            result["length"] = len(answer)
            if mode == "answer":
                result["answer"] = answer
    return result


if __name__ == "__main__":
    print(json.dumps(inspect(*sys.argv[1:]), ensure_ascii=False))
