// The page hello-slot adds: a to-do list for the project you are in, with the number
// still open beside its label in the sidebar.
//
// The list is kept by the server half (GET/POST /todos, in the plugin's kv). Every
// change comes back as a plugin-event with the whole list in it, so each open tab,
// this one included, is brought up to date by the same few lines.
import { useEffect, useState } from "react";
import { Circle, CircleCheck, ListTodo, Trash2 } from "lucide-react";
import { create } from "zustand";
import type { ClientHost, PluginProjectRef } from "@dispatch/plugin-sdk";

interface Todo {
  id: string;
  text: string;
  done: boolean;
}

export function registerTodos(host: ClientHost): void {
  // By project. The page is mounted anew for each project, but this is not: anything
  // kept outside a component has to say whose it is.
  const useLists = create<Record<string, Todo[]>>(() => ({}));
  const loading = new Set<string>();

  async function load(project: string): Promise<void> {
    if (loading.has(project)) return; // The count and the page both ask.
    loading.add(project);
    try {
      const res = await host.api.fetch(`todos?project=${encodeURIComponent(project)}`);
      if (!res.ok) throw new Error(`the server answered ${res.status}`);
      const { items } = (await res.json()) as { items: Todo[] };
      // An event that came in meanwhile is newer than this answer.
      useLists.setState((s) => (project in s ? s : { [project]: items }));
    } catch (err) {
      host.toast("Could not load the to-do list", { kind: "error", detail: String(err) });
    } finally {
      loading.delete(project);
    }
  }

  function useTodos(project: string): Todo[] | undefined {
    const items = useLists((s) => s[project]);
    const missing = items === undefined;
    useEffect(() => {
      if (missing) void load(project);
    }, [project, missing]);
    return items;
  }

  function Page({ project }: { project: PluginProjectRef }) {
    return <TodoPage host={host} project={project} items={useTodos(project.id)} />;
  }

  host.events.onPlugin((payload) => {
    const { todos } = payload as { todos?: { project: string; items: Todo[] } };
    if (todos) useLists.setState({ [todos.project]: todos.items });
  });
  // Connected again: events may have been missed, so read afresh.
  host.events.on("hello", () => useLists.setState({}, true));

  // `?.`: a Dispatch from before pages has no `slots.page`. There the rest of the
  // plugin works as it always did.
  host.slots.page?.({
    id: "todos",
    label: "To-do",
    icon: ListTodo,
    description: "a list for this project, from the hello-slot example",
    keywords: "todo tasks checklist",
    useCount: (project) => useTodos(project.id)?.filter((t) => !t.done).length,
    render: (project) => <Page project={project} />,
  });
}

function TodoPage({ host, project, items }: { host: ClientHost; project: PluginProjectRef; items: Todo[] | undefined }) {
  const { Button, IconButton } = host.ui;
  const [text, setText] = useState("");

  const change = async (op: { add: string } | { toggle: string } | { remove: string }) => {
    const res = await host.api
      .fetch("todos", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ project: project.id, ...op }),
      })
      .catch(() => null);
    if (!res?.ok) host.toast("Could not change the to-do list", { kind: "error" });
    return !!res?.ok;
  };

  return (
    <div className="mx-auto w-full max-w-2xl space-y-3 p-4">
      <div>
        <p className="text-sm font-medium text-primary">{project.name}</p>
        <p className="cm-mono break-all text-xs text-muted">{project.repoPath ?? "no repository"}</p>
      </div>
      <form
        className="flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          const add = text.trim();
          // Cleared once it is saved, so a failure loses nothing.
          if (add) void change({ add }).then((ok) => ok && setText(""));
        }}
      >
        <input
          aria-label="New to-do"
          placeholder="What needs doing?"
          value={text}
          onChange={(e) => setText(e.target.value)}
          className="w-full rounded-md border border-line bg-inset px-2.5 py-[7px] text-base text-primary outline-none placeholder:text-faint focus:border-accent-line"
        />
        <Button type="submit" variant="primary" disabled={!text.trim()}>
          Add
        </Button>
      </form>
      {items?.length === 0 && <p className="text-xs text-muted">Nothing to do in {project.name}.</p>}
      <ul className="divide-y divide-line-soft">
        {items?.map((t) => (
          <li key={t.id} className="flex items-center gap-2 py-1.5">
            <IconButton tip={t.done ? "Not done" : "Done"} aria-pressed={t.done} onClick={() => void change({ toggle: t.id })}>
              {t.done ? <CircleCheck /> : <Circle />}
            </IconButton>
            <span className={`min-w-0 flex-1 break-words text-sm ${t.done ? "text-faint line-through" : "text-secondary"}`}>{t.text}</span>
            <IconButton tip="Delete" onClick={() => void change({ remove: t.id })}>
              <Trash2 />
            </IconButton>
          </li>
        ))}
      </ul>
    </div>
  );
}
