import { memo, useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { useProject } from "@fabdesk/client-core";
import { useProjectBlobUrl } from "../hooks/queries";
import { useUiStore } from "../stores/ui";
import { basename, cn, isImagePath, isWindowsDrivePath, localFilePath, projectRelativePath } from "../util";
import { ProjectImage } from "./ProjectImage";
import { useCore } from "@fabdesk/client-core";

import { HighlightCache } from "./highlight-cache";

type Shiki = typeof import("shiki");
let shikiPromise: Promise<Shiki> | null = null;
function loadShiki(): Promise<Shiki> {
  shikiPromise ??= import("shiki");
  return shikiPromise;
}

const cache = new HighlightCache();

export const CodeBlock = memo(function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const key = `${lang} ${code}`;
  const [highlight, setHighlight] = useState<{ key: string; html: string } | null>(() => {
    const html = cache.get(key);
    return html === undefined ? null : { key, html };
  });
  const html = highlight?.key === key ? highlight.html : null;
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(copyTimer.current), []);
  useEffect(() => {
    let alive = true;
    const cached = cache.get(key);
    if (cached !== undefined) {
      setHighlight({ key, html: cached });
      return;
    }
    // Debounce: streaming text re-renders too often to highlight every keystroke.
    const handle = setTimeout(() => {
      loadShiki()
        .then(async (shiki) => {
          const langs = shiki.bundledLanguages as Record<string, unknown>;
          const language = lang in langs ? lang : "text";
          const out = await shiki.codeToHtml(code, {
            lang: language,
            themes: { light: "github-light", dark: "github-dark" },
            defaultColor: false,
          });
          if (alive) {
            cache.set(key, out);
            setHighlight({ key, html: out });
          }
        })
        .catch(() => {
          if (alive) setHighlight(null);
        });
    }, 250);
    return () => {
      alive = false;
      clearTimeout(handle);
    };
  }, [key, code, lang]);
  return (
    <div className="group relative">
      <div className="absolute right-1.5 top-1.5 flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100">
        <span className="rounded bg-panel px-1.5 py-0.5 font-mono text-[10px] text-muted">{lang}</span>
        <button
          className="rounded bg-panel px-1.5 py-0.5 text-[10px] text-fg hover:bg-panel-2/70"
          onClick={() => {
            const bridge = (globalThis as { fabdesk?: { copyText?: (value: string) => Promise<void> } }).fabdesk;
            const op = typeof bridge?.copyText === "function" ? bridge.copyText(code) : navigator.clipboard.writeText(code);
            void op.then(() => {
              setCopiedKey(key);
              clearTimeout(copyTimer.current);
              copyTimer.current = setTimeout(() => setCopiedKey(null), 1200);
            }).catch(() => {});
          }}
        >
          {copiedKey === key ? "copied" : "copy"}
        </button>
      </div>
      {html ? (
        <div dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <pre>
          <code>{code}</code>
        </pre>
      )}
    </div>
  );
});

type CodeProps = ComponentProps<"code"> & { node?: unknown };
type PreProps = ComponentProps<"pre"> & { node?: unknown };
type AnchorProps = ComponentProps<"a"> & { node?: unknown };
type ImgProps = ComponentProps<"img"> & { node?: unknown };

function ProjectFileLink({
  projectId,
  href,
  absolutePath,
  children,
  ...props
}: AnchorProps & { projectId: string; href: string; absolutePath: string }) {
  const { url } = useProjectBlobUrl(projectId, href);
  const { host } = useCore();
  const label = children || basename(href);
  return (
    <a
      {...props}
      href={url ?? "#"}
      target="_blank"
      rel="noreferrer"
      title={absolutePath}
      onClick={(event) => {
        if (host.openPath) {
          event.preventDefault();
          void host.openPath(absolutePath);
          return;
        }
        if (!url) event.preventDefault();
        props.onClick?.(event);
      }}
    >
      {label}
    </a>
  );
}

function linkBareFileUrls(text: string): string {
  return text.replace(/(^|[\s(])((?:file:\/\/)[^\s)<]+)(?=$|[\s).,;!?])/gm, (_match, prefix: string, url: string) => {
    const decoded = (() => {
      try {
        return decodeURIComponent(new URL(url).pathname).split("/").pop() || url;
      } catch {
        return url;
      }
    })();
    return `${prefix}[${decoded}](${url})`;
  });
}

function urlTransform(url: string): string {
  // Recognize file:// and Windows drive paths (e.g. C:/...) before defaultUrlTransform,
  // which treats a single drive letter as an unknown URL scheme and strips it to "".
  if (url.startsWith("file://") || isWindowsDrivePath(url)) return url;
  return defaultUrlTransform(url);
}

export const Markdown = memo(function Markdown({ text, className }: { text: string; className?: string }) {
  const projectId = useUiStore((s) => s.activeProjectId);
  const project = useProject(projectId).data;
  const root = project?.path ?? null;
  // ReactMarkdown treats these functions as component types. Recreating them
  // on each streamed token unmounts the entire highlighted code subtree even
  // when its source is unchanged. Only project link/image context can change them.
  const components = useMemo<Components>(() => ({
    code(props: CodeProps) {
      const { className, children, node: _node, ...rest } = props;
      void _node;
      const match = /language-([\w-]+)/.exec(className ?? "");
      if (match?.[1]) {
        const code = String(children ?? "").replace(/\n$/, "");
        return <CodeBlock code={code} lang={match[1]} />;
      }
      return (
        <code className={className} {...rest}>
          {children}
        </code>
      );
    },
    pre(props: PreProps) {
      // A fenced block with a language renders its own <pre> via CodeBlock; avoid nesting.
      const { children, node: _node, ...rest } = props;
      void _node;
      const child = Array.isArray(children) ? children[0] : children;
      const cls = (child as { props?: { className?: string } } | null)?.props?.className ?? "";
      if (/language-/.test(cls)) return <>{children}</>;
      return <pre {...rest}>{children}</pre>;
    },
    a(props: AnchorProps) {
      const { node: _node, href, children, ...rest } = props;
      void _node;
      const projectPath = typeof href === "string" ? projectRelativePath(href, root) : null;
      if (projectId && projectPath && root) {
        const sep = root.includes("\\") ? "\\" : "/";
        const joined = `${root.replace(/[\\/]+$/, "")}${sep}${projectPath.replace(/\//g, sep)}`;
        return (
          <ProjectFileLink {...rest} projectId={projectId} href={projectPath} absolutePath={joined}>
            {children || basename(projectPath)}
          </ProjectFileLink>
        );
      }
      // Preserve visible labels if a local/blocked/sanitized target cannot be opened.
      if (!href || localFilePath(href)) {
        return <span className="text-muted">{children || (href ? basename(href) : "")}</span>;
      }
      return (
        <a {...rest} href={href} target="_blank" rel="noreferrer">
          {children}
        </a>
      );
    },
    img(props: ImgProps) {
      const { node: _node, src, alt, className } = props;
      void _node;
      const projectPath = typeof src === "string" ? projectRelativePath(src, root) : null;
      if (projectId && projectPath && isImagePath(projectPath)) {
        return (
          <ProjectImage
            projectId={projectId}
            path={projectPath}
            {...(alt !== undefined ? { alt } : {})}
            {...(className !== undefined ? { className } : {})}
          />
        );
      }
      if (!src || localFilePath(src)) {
        return <span className="text-xs text-muted">{alt || "Image unavailable"}</span>;
      }
      return <img src={src} {...(alt !== undefined ? { alt } : {})} {...(className !== undefined ? { className } : {})} />;
    },
  }), [projectId, root]);
  return (
    <div className={cn("fd-prose break-words", className)}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components} urlTransform={urlTransform}>
        {linkBareFileUrls(text)}
      </ReactMarkdown>
    </div>
  );
});
