import uuid
import os
import uvicorn
import json
from fastapi import FastAPI, Request, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from fastapi.routing import APIRouter
from typing import Optional, Dict, Any, List
from pydantic import BaseModel

from core.engine.orchestrator import NovelOrchestrator
from core.models.provider import ModelProvider, ModelConfig
from core.qmd.hammercui_adapter import HammercuiQMDAdapter

app = FastAPI(
    title="Novel Agent API",
    description="Backend server for Multi-Agent Novel Writing System",
    version="0.1.0"
)

# 1. Configure CORS for Electron frontend and local web
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],  # Adjust this in production
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# 2. Global Exception Handler
@app.exception_handler(Exception)
async def global_exception_handler(request: Request, exc: Exception):
    return JSONResponse(
        status_code=500,
        content={
            "message": "Internal server error", 
            "details": str(exc)
        },
    )

# 3. Basic Routes / Health Check
@app.get("/")
async def root():
    return {
        "status": "ok", 
        "message": "Novel Agent API is running. Visit /docs for Swagger UI."
    }

@app.get("/health")
async def health_check():
    return {"status": "healthy"}

# 4. API Endpoints
api_router = APIRouter(prefix="/api/v1")

# Global Orchestrator Instance
provider = ModelProvider()
orchestrator = NovelOrchestrator(provider)

def merge_agent_llm_configs(agent_configs: Optional[Dict[str, Any]], unified: Optional[Dict[str, Any]] = None) -> Optional[Dict[str, Any]]:
    if not agent_configs:
        return agent_configs
    unified = unified or {}
    merged = {}
    for name, config in agent_configs.items():
        config = dict(config or {})
        merged[name] = {
            **config,
            "url": config.get("url") or unified.get("url") or "",
            "key": config.get("key") or unified.get("key") or "",
            "provider": config.get("provider") or unified.get("provider") or "openai",
            "model": config.get("model") or unified.get("model") or "",
        }
    return merged

class StartGenerationRequest(BaseModel):
    chapter_number: int
    context: str
    thread_id: Optional[str] = None
    novel_path: Optional[str] = None
    agent_skill_bindings: Optional[Dict[str, List[str]]] = None
    llm_config: Optional[Dict[str, Any]] = None  # 前端 UI 的统一模型配置（覆盖 config.json）
    agent_llm_configs: Optional[Dict[str, Any]] = None  # 前端 UI 的分 Agent 模型配置

class ResumeGenerationRequest(BaseModel):
    user_input: Optional[Dict[str, Any]] = None

class QMDStatusRequest(BaseModel):
    novel_path: str

class QMDSearchRequest(BaseModel):
    novel_path: str
    query: str
    agent: str = "writer"
    top_k: int = 6

class QMDRebuildRequest(BaseModel):
    novel_path: str
    prepare_hammercui_collection: bool = True

@api_router.post("/generate/start")
async def start_generation(req: StartGenerationRequest):
    thread_id = req.thread_id or str(uuid.uuid4())
    try:
        # 如果前端传了模型配置，覆盖默认配置：优先分 Agent 配置
        if req.agent_llm_configs:
            provider.update_config(agent_llm_configs=merge_agent_llm_configs(req.agent_llm_configs, req.llm_config))
        elif req.llm_config:
            provider.update_config(
                base_url=req.llm_config.get('url'),
                api_key=req.llm_config.get('key'),
                model=req.llm_config.get('model'),
                provider=req.llm_config.get('provider'),
            )
        orchestrator.start_background(
            raw_context=req.context,
            chapter_number=req.chapter_number,
            thread_id=thread_id,
            novel_path=req.novel_path,
            agent_skill_bindings=req.agent_skill_bindings,
        )
        return {
            "status": "success",
            "thread_id": thread_id,
            "message": "Workflow started. Check status to see progress.",
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@api_router.get("/generate/status/{thread_id}")
async def get_generation_status(thread_id: str):
    config = {"configurable": {"thread_id": thread_id}}
    try:
        meta = orchestrator.get_run_meta(thread_id)
        meta_values = meta.get("values") or {}
        values = meta_values
        next_nodes = []
        tasks = []
        try:
            state = orchestrator.graph.get_state(config)
            graph_values = state.values or {}
            values = {**graph_values, **meta_values}
            next_nodes = list(state.next or [])
            tasks = [task.id for task in state.tasks] if getattr(state, 'tasks', None) else []
        except Exception:
            if not values and not meta:
                raise

        status = meta.get("status") or ("completed" if values and not next_nodes else "running")
        is_finished = status in ("completed", "failed") or (status not in ("running", "paused") and values and not next_nodes)
        
        return {
            "thread_id": thread_id,
            "status": status,
            "error": meta.get("error"),
            "values": values,
            "next_nodes": next_nodes,
            "is_finished": is_finished,
            "tasks": tasks
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@api_router.post("/generate/resume/{thread_id}")
async def resume_generation(thread_id: str, req: ResumeGenerationRequest):
    try:
        orchestrator.resume_background(
            thread_id=thread_id,
            user_input=req.user_input
        )
        return {
            "status": "success",
            "thread_id": thread_id,
            "message": "Workflow resumed.",
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@api_router.post("/qmd/status")
async def qmd_status(req: QMDStatusRequest):
    """Return observable retrieval status for the selected novel project."""
    try:
        qmd_context = orchestrator._fetch_qmd_context(req.novel_path)
        documents = orchestrator._qmd_documents(qmd_context)
        paths = orchestrator._qmd_index_paths(req.novel_path)
        adapter = HammercuiQMDAdapter()
        return {
            "status": "success",
            "novel_path": qmd_context.get("novel_path"),
            "document_count": len(documents),
            "lite_index": {
                "db_path": str(paths["db"]),
                "meta_path": str(paths["meta"]),
                "exists": paths["db"].exists(),
                "meta_exists": paths["meta"].exists(),
            },
            "hammercui": {
                "enabled": adapter.enabled,
                "mode": adapter.mode,
                "server_url": adapter.server_url,
                "collection_path": str(paths["dir"] / "hammercui_collection"),
                "collection_exists": (paths["dir"] / "hammercui_collection").exists(),
            },
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@api_router.post("/qmd/search")
async def qmd_search(req: QMDSearchRequest):
    """Run the same retrieval path used by agents and return selected context chunks."""
    try:
        qmd_context = orchestrator._fetch_qmd_context(req.novel_path)
        result = orchestrator._retrieve_qmd_context(
            qmd_context,
            req.query,
            req.agent,
            top_k=max(1, min(req.top_k, 20)),
        )
        return {
            "status": "success",
            "retrieval": result,
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@api_router.post("/qmd/rebuild")
async def qmd_rebuild(req: QMDRebuildRequest):
    """Force rebuild of the lite retrieval index and optionally prepare a hammercui collection."""
    try:
        qmd_context = orchestrator._fetch_qmd_context(req.novel_path)
        db_path = orchestrator._ensure_lite_vector_index(req.novel_path, force=True)
        documents = orchestrator._qmd_documents(qmd_context)
        collection_path = None
        if req.prepare_hammercui_collection and documents:
            adapter = HammercuiQMDAdapter({"backend": "hammercui", "mode": "http", "auto_index": False})
            fingerprint = orchestrator._qmd_source_fingerprint(req.novel_path)
            collection_dir, _ = adapter.prepare_collection(req.novel_path, documents, fingerprint)
            collection_path = str(collection_dir)
        return {
            "status": "success",
            "novel_path": qmd_context.get("novel_path"),
            "document_count": len(documents),
            "lite_index": str(db_path) if db_path else None,
            "hammercui_collection": collection_path,
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

# 5. 流式对话端点（直接调用 LLM，支持思考过程展示）
class ChatMessage(BaseModel):
    role: str  # "user" | "assistant" | "system"
    content: str

class ChatRequest(BaseModel):
    message: str
    history: Optional[List[Dict[str, Any]]] = None  # 历史消息 [{role, content}]
    system_prompt: Optional[str] = None  # 系统提示词（写作助手角色）
    llm_config: Optional[Dict[str, Any]] = None  # 前端 UI 的统一模型配置
    agent_llm_configs: Optional[Dict[str, Any]] = None  # 前端 UI 的分 Agent 模型配置
    novel_path: Optional[str] = None  # 当前选中的小说项目路径
    agent_skill_bindings: Optional[Dict[str, List[str]]] = None

@api_router.post("/chat/stream")
async def chat_stream(req: ChatRequest):
    """SSE 流式输出 LLM 回复，支持多轮上下文 + 思考过程展示。"""
    # 应用前端配置：优先分 Agent 配置，再统一配置
    if req.agent_llm_configs:
        provider.update_config(agent_llm_configs=merge_agent_llm_configs(req.agent_llm_configs, req.llm_config))
    elif req.llm_config:
        provider.update_config(
            base_url=req.llm_config.get('url'),
            api_key=req.llm_config.get('key'),
            model=req.llm_config.get('model'),
            provider=req.llm_config.get('provider'),
        )

    async def event_generator():
        try:
            # 自由对话默认使用 writer 配置，没有则回退统一配置
            # 构建完整消息序列：[system, ...history, user]
            messages = []

            # 系统提示词（写作助手角色设定 + 当前小说上下文）
            system_parts = []
            context_prompt = orchestrator.build_chat_context_prompt(req.novel_path)
            if context_prompt:
                system_parts.append(context_prompt)
            if req.system_prompt and req.system_prompt.strip():
                system_parts.append(req.system_prompt.strip())
            writer_skill_context = orchestrator._skill_context(
                {"agent_skill_bindings": req.agent_skill_bindings or {}},
                "writer",
            )
            if writer_skill_context:
                system_parts.append(writer_skill_context.strip())
            if system_parts:
                messages.append({"role": "system", "content": "\\n\\n".join(system_parts)})

            # 历史上下文（最近20条，避免 token 爆炸）
            if req.history:
                recent = req.history[-20:]
                for h in recent:
                    role = h.get('role', 'user')
                    content = h.get('content', '')
                    if content:  # 跳过空内容
                        messages.append({"role": role, "content": content})

            # 当前用户消息
            messages.append({"role": "user", "content": req.message})

            response = provider.completion('writer', messages, stream=True)

            full_content = ""
            full_thinking = ""
            is_thinking = False

            for chunk in response:
                delta = chunk.choices[0].delta if chunk.choices else None
                if not delta:
                    continue

                # 检查 thinking / reasoning content（Claude extended thinking）
                content = getattr(delta, 'content', None) or ''
                thinking_content = getattr(delta, 'reasoning_content', None) or ''

                # 也检查 OpenAI 格式的 reasoning
                if not thinking_content:
                    thinking_content = getattr(delta, 'thinking', None) or ''

                if thinking_content:
                    full_thinking += thinking_content
                    # SSE: thinking 事件（前端可折叠展示）
                    yield f"data: {json.dumps({'type': 'thinking', 'content': thinking_content}, ensure_ascii=False)}\n\n"
                    continue

                if content:
                    full_content += content
                    # SSE: content 事件（逐 token 输出）
                    yield f"data: {json.dumps({'type': 'content', 'text': content}, ensure_ascii=False)}\n\n"

            # SSE: done 事件
            yield f"data: {json.dumps({'type': 'done', 'full_content': full_content, 'full_thinking': full_thinking}, ensure_ascii=False)}\n\n"

        except Exception as e:
            error_msg = str(e)
            yield f"data: {json.dumps({'type': 'error', 'error': error_msg}, ensure_ascii=False)}\n\n"

    return StreamingResponse(event_generator(), media_type="text/event-stream",
                            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})

# 必须在所有路由定义之后 include router
app.include_router(api_router)

if __name__ == "__main__":
    # Start the application using uvicorn
    uvicorn.run("server:app", host="127.0.0.1", port=8000, reload=False)
