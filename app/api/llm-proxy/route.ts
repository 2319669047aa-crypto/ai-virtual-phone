// app/api/llm-proxy/route.ts
// 服务端 LLM 请求代理 — 让浏览器端的 AI 请求绕过 CORS 限制。
// 浏览器把目标 URL + 请求头 + 请求体发到这里，由服务端转发并流式返回结果。
import { NextRequest, NextResponse } from "next/server";

// Vercel 最长函数执行时间（秒），覆盖大部分长对话场景
export const maxDuration = 300;

/** SSRF 防线：禁止代理访问本机/内网/云元数据地址 */
function blockedReason(rawUrl: string): string | null {
    let url: URL;
    try {
        url = new URL(rawUrl);
    } catch {
        return "URL 格式不合法";
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
        return "只允许 http/https 协议";
    }
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (
        host === "localhost" ||
        host === "::1" ||
        host.endsWith(".localhost") ||
        host.endsWith(".local") ||
        host.endsWith(".internal")
    ) return "不允许访问本机或内网地址";

    const parts = host.split(".").map(Number);
    if (parts.length === 4 && parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) {
        const [a, b] = parts;
        if (
            a === 0 || a === 10 || a === 127 ||
            (a === 169 && b === 254) ||
            (a === 172 && b >= 16 && b <= 31) ||
            (a === 192 && b === 168) ||
            (a === 100 && b >= 64 && b <= 127)
        ) return "不允许访问内网地址";
    }
    return null;
}

export async function POST(req: NextRequest) {
    try {
        const { url, method, headers, body } = await req.json() as {
            url: string;
            method?: string;
            headers?: Record<string, string>;
            body?: string;
        };

        if (!url || typeof url !== "string") {
            return NextResponse.json({ error: "缺少 url 参数" }, { status: 400 });
        }
        const blocked = blockedReason(url);
        if (blocked) {
            return NextResponse.json({ error: blocked }, { status: 400 });
        }

        const fetchMethod = (method || "POST").toUpperCase();
        const fetchHeaders: Record<string, string> = { ...(headers || {}) };

        // 客户端断开时同步取消上游请求，避免浪费服务端资源
        const controller = new AbortController();
        const cancelOnAbort = () => controller.abort();
        req.signal.addEventListener("abort", cancelOnAbort);

        let upstream: Response;
        try {
            upstream = await fetch(url, {
                method: fetchMethod,
                headers: fetchHeaders,
                ...(body !== undefined && fetchMethod !== "GET" ? { body } : {}),
                signal: controller.signal,
            });
        } finally {
            req.signal.removeEventListener("abort", cancelOnAbort);
        }

        const contentType = upstream.headers.get("Content-Type") ?? "application/json";

        // 直接将上游响应 body 流式传回浏览器（同时兼容 SSE 流式和普通 JSON）
        return new NextResponse(upstream.body, {
            status: upstream.status,
            headers: {
                "Content-Type": contentType,
                "Cache-Control": "no-cache, no-store",
                "X-Accel-Buffering": "no",   // 禁用 Nginx 缓冲，确保 SSE 实时推送
            },
        });
    } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
            return new NextResponse(null, { status: 499 });
        }
        const msg = err instanceof Error ? err.message : String(err);
        return NextResponse.json({ error: `代理失败: ${msg}` }, { status: 502 });
    }
}
