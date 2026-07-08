import os
import json
from types import SimpleNamespace
from typing import Dict, Any, Optional, List
from urllib.parse import urlparse
import requests

class ModelConfig:
    def __init__(self, config_path: str = "config.json"):
        self.config_path = config_path
        self.config = self._load_config()

    def _load_config(self) -> Dict[str, Any]:
        if os.path.exists(self.config_path):
            with open(self.config_path, 'r', encoding='utf-8') as f:
                return json.load(f)
        return {}

    def get_agent_model_config(self, agent_name: str) -> Optional[Dict[str, Any]]:
        return self.config.get("agent_models", {}).get(agent_name)

    def get_provider_config(self, provider_name: str) -> Optional[Dict[str, Any]]:
        return self.config.get("providers", {}).get(provider_name)


class ModelProvider:
    def __init__(self, config_path: str = "config.json"):
        self.config_mgr = ModelConfig(config_path)
        self._override = None   # 运行时动态配置（来自前端 UI）
        self._setup_environment()

    def update_config(self, base_url: str = None, api_key: str = None,
                      model: str = None, provider: str = None,
                      agent_llm_configs: Dict[str, Any] = None):
        """运行时从前端 UI 接收的模型配置，覆盖默认 config.json。
        支持两种模式：
        - 统一模式：所有 agent 使用同一个模型（base_url/api_key/model/provider）
        - 专家模式：每个 agent 独立配置（agent_llm_configs）
        """
        if agent_llm_configs:
            self._override = { 'agent_llm_configs': agent_llm_configs }
        elif model:
            self._override = {
                'base_url': base_url,
                'api_key': api_key,
                'model': model,
                'provider': provider or 'openai',
            }
        # 同步第一个可用 key 到环境变量，兼容部分第三方 SDK / 本地调试脚本。
        effective_key = api_key
        if agent_llm_configs and not effective_key:
            for ac in agent_llm_configs.values():
                if ac.get('key'):
                    effective_key = ac['key']
                    provider = ac.get('provider', provider or 'openai')
                    break
        if effective_key:
            prov = (provider or 'openai').lower()
            if prov == 'anthropic':
                os.environ['ANTHROPIC_API_KEY'] = effective_key
            else:
                os.environ['OPENAI_API_KEY'] = effective_key
        if base_url:
            os.environ['OPENAI_API_BASE'] = base_url

    def _get_effective_config(self, agent_name: str):
        """返回当前有效的模型配置：优先 agent 独立 override > 统一 override > config.json"""
        if self._override and self._override.get('agent_llm_configs'):
            ac = self._override['agent_llm_configs'].get(agent_name)
            if ac and ac.get('model'):
                return self._normalize_model_config(agent_name, {
                    'provider': ac.get('provider', 'openai'),
                    'model': ac['model'],
                    'temperature': ac.get('temperature', 0.7),
                    '_override_base_url': ac.get('url'),
                    '_override_key': ac.get('key'),
                })
        if self._override and self._override.get('model'):
            oc = self._override
            return self._normalize_model_config(agent_name, {
                'provider': oc['provider'],
                'model': oc['model'],
                'temperature': 0.7,
                '_override_base_url': oc['base_url'],
                '_override_key': oc['api_key'],
            })
        return self._normalize_model_config(agent_name, self.config_mgr.get_agent_model_config(agent_name))

    def _setup_environment(self):
        """Setup API keys in environment variables if present in config."""
        providers = self.config_mgr.config.get("providers", {})
        
        # OpenAI
        if "openai" in providers and "api_key" in providers["openai"]:
            os.environ["OPENAI_API_KEY"] = providers["openai"]["api_key"]
            if "base_url" in providers["openai"]:
                os.environ["OPENAI_API_BASE"] = providers["openai"]["base_url"]
        
        # Anthropic
        if "anthropic" in providers and "api_key" in providers["anthropic"]:
            os.environ["ANTHROPIC_API_KEY"] = providers["anthropic"]["api_key"]
            
        # Local
        if "local" in providers and "base_url" in providers["local"]:
            pass

    def _normalize_provider_name(self, provider: str) -> str:
        return str(provider or 'openai').strip().lower() or 'openai'

    def _normalize_model_config(self, agent_name: str, agent_config: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        if not agent_config:
            return None
        config = dict(agent_config)
        config["provider"] = self._normalize_provider_name(config.get("provider"))
        return config

    def _build_completion_kwargs(self, agent_config: Dict[str, Any], messages: List[Dict[str, str]], stream: bool = False) -> Dict[str, Any]:
        provider_name = self._normalize_provider_name(agent_config.get("provider"))
        model_name = agent_config.get("model")
        temperature = agent_config.get("temperature", 0.7)
        base_url = agent_config.get("_override_base_url")
        api_key = agent_config.get("_override_key")
        request_model = self._format_model_string(provider_name, model_name)
        next_messages = [dict(msg) for msg in messages]

        kwargs = {
            "provider": provider_name,
            "model": request_model,
            "messages": next_messages,
            "temperature": temperature
        }
        if stream:
            kwargs["stream"] = True

        provider_config = self.config_mgr.get_provider_config(provider_name) or {}
        if not base_url:
            base_url = provider_config.get("base_url")
        if not api_key:
            api_key = provider_config.get("api_key")

        # 运行时 override 的 base_url 和 api_key
        if base_url:
            kwargs["api_base"] = base_url
        if api_key and provider_name != "anthropic":
            kwargs["api_key"] = api_key
        elif api_key and provider_name == "anthropic":
            os.environ["ANTHROPIC_API_KEY"] = api_key

        # Handle local models specifics (config.json 方式)
        if provider_name == "local" and not kwargs.get("api_base"):
             local_config = self.config_mgr.get_provider_config("local")
             if local_config and "base_url" in local_config:
                 kwargs["api_base"] = local_config["base_url"]

        return kwargs

    def _api_url(self, api_base: str, provider_name: str) -> str:
        base = (api_base or "").rstrip("/")
        if not base:
            if provider_name == "local":
                base = "http://127.0.0.1:11434/v1"
            else:
                base = "https://api.openai.com/v1"
        if base.endswith("/chat/completions"):
            return base
        return base + "/chat/completions"

    def _headers(self, api_key: Optional[str]) -> Dict[str, str]:
        headers = {"Content-Type": "application/json"}
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"
        return headers

    def _to_chat_completion(self, payload: Dict[str, Any]) -> Any:
        content = ""
        choices = payload.get("choices") or []
        if choices:
            message = choices[0].get("message") or {}
            content = message.get("content") or ""
        return SimpleNamespace(
            choices=[
                SimpleNamespace(
                    message=SimpleNamespace(content=content)
                )
            ]
        )

    def _parse_json_response(self, response: requests.Response) -> Dict[str, Any]:
        text = response.text or ""
        if not text.strip():
            raise RuntimeError(f"empty response from model gateway (HTTP {response.status_code})")
        try:
            return response.json()
        except ValueError as exc:
            preview = text[:500].replace("\n", "\\n")
            raise RuntimeError(f"non-json response from model gateway (HTTP {response.status_code}): {preview}") from exc

    def _stream_chat_completion(self, url: str, headers: Dict[str, str], payload: Dict[str, Any]):
        with requests.post(url, headers=headers, json=payload, stream=True, timeout=(12, 180)) as response:
            if response.status_code >= 400:
                raise RuntimeError(f"HTTP {response.status_code}: {response.text[:1000]}")
            for raw_line in response.iter_lines(decode_unicode=True):
                if not raw_line:
                    continue
                line = raw_line.strip()
                if not line:
                    continue
                if line.startswith("data:"):
                    line = line[5:].strip()
                if not line or line == "[DONE]":
                    continue
                try:
                    data = json.loads(line)
                except json.JSONDecodeError:
                    continue
                choices = data.get("choices") or []
                if not choices:
                    continue
                delta = choices[0].get("delta") or {}
                yield SimpleNamespace(
                    choices=[
                        SimpleNamespace(
                            delta=SimpleNamespace(
                                content=delta.get("content"),
                                reasoning_content=delta.get("reasoning_content"),
                                thinking=delta.get("thinking"),
                            )
                        )
                    ]
                )

    def completion(self, agent_name: str, messages: List[Dict[str, str]], stream: bool = False):
        """Call the configured OpenAI-compatible endpoint without importing LiteLLM at server startup."""
        agent_config = self._get_effective_config(agent_name)
        if not agent_config:
            raise ValueError(f"No model configuration found for agent: {agent_name}")

        kwargs = self._build_completion_kwargs(agent_config, messages, stream=stream)
        provider_name = kwargs.get("provider", "openai")
        request_model = kwargs["model"]
        api_base = kwargs.get("api_base") or ""
        api_host = urlparse(api_base).netloc or api_base
        system_chars = sum(len(str(m.get("content") or "")) for m in kwargs.get("messages", []) if m.get("role") == "system")
        user_chars = sum(len(str(m.get("content") or "")) for m in kwargs.get("messages", []) if m.get("role") == "user")
        print(
            "[ModelProvider] call "
            f"agent={agent_name} model={request_model} provider={agent_config.get('provider')} "
            f"api_host={api_host or 'default'} key={'yes' if kwargs.get('api_key') else 'env/default'} "
            f"stream={stream} messages={len(kwargs.get('messages', []))} system_chars={system_chars} user_chars={user_chars}",
            flush=True,
        )
        if provider_name == "anthropic":
            raise RuntimeError("当前轻量调用层暂不直接支持 Anthropic 原生接口，请通过 OpenAI 兼容中转站配置该模型。")

        url = self._api_url(api_base, provider_name)
        payload = {
            "model": request_model,
            "messages": kwargs.get("messages", []),
            "temperature": kwargs.get("temperature", 0.7),
            "stream": bool(stream),
        }
        headers = self._headers(kwargs.get("api_key") or os.environ.get("OPENAI_API_KEY"))
        try:
            if stream:
                return self._stream_chat_completion(url, headers, payload)
            response = requests.post(url, headers=headers, json=payload, timeout=(12, 180))
            if response.status_code >= 400:
                raise RuntimeError(f"HTTP {response.status_code}: {response.text[:1000]}")
            return self._to_chat_completion(self._parse_json_response(response))
        except Exception as e:
            raise RuntimeError(
                f"模型调用失败（agent={agent_name}，model={request_model}）：{str(e)}"
            )

    def generate_response(self, agent_name: str, messages: List[Dict[str, str]]) -> str:
        """Generate response routed based on agent name."""
        # Use the same streaming path as the chat UI. Some OpenAI-compatible
        # gateways handle custom frontier models more reliably in stream mode.
        try:
            response = self.completion(agent_name, messages, stream=True)
            parts = []
            for chunk in response:
                choices = getattr(chunk, "choices", None) or []
                if not choices:
                    continue
                delta = getattr(choices[0], "delta", None)
                content = getattr(delta, "content", None) if delta else None
                if content:
                    parts.append(content)
            text = "".join(parts).strip()
            if text:
                return text
            raise RuntimeError("empty response from model gateway stream")
        except Exception as stream_exc:
            print(
                f"[ModelProvider] stream fallback failed agent={agent_name}: {stream_exc}",
                flush=True,
            )
            if self._is_gateway_rejection(stream_exc):
                raise RuntimeError(str(stream_exc))

        try:
            response = self.completion(agent_name, messages, stream=False)
            return response.choices[0].message.content
        except Exception as e:
            raise RuntimeError(str(e))

    def _is_gateway_rejection(self, exc: Exception) -> bool:
        text = str(exc).lower()
        return any(marker in text for marker in (
            "your request was blocked",
            "content_filter",
            "content filter",
            "policy",
            "safety",
            "blocked",
            "empty response",
            "non-json response",
            "expecting value",
            "jsondecodeerror",
        ))

    def _format_model_string(self, provider: str, model: str) -> str:
        """
        Format the model string for OpenAI-compatible gateways.
        """
        if provider == "local":
            return model
        return model

