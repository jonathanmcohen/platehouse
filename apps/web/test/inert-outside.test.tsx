// @vitest-environment jsdom
// useInertOutside makes everything beside an open dialog, and beside each of
// its ancestors, inert. These tests cover what happens when the page around
// the dialog changes while it is open: an element taken out is let go, one
// put back is held again, a move (taken out and put back in one batch, as
// React's keyed reorder does) is still held, and a quiet live region is
// watched by one observer however often it moves.
//
// A small component calls the hook on a div it renders; the siblings are
// built by hand beside the container, in the body.
import { act, type ReactNode, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { useInertOutside } from "../src/settings/useInertOutside";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let built: Element[];

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  built = [];
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  for (const element of built) element.remove();
  vi.unstubAllGlobals();
});

function Isolated({ open, children }: { open: boolean; children?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useInertOutside(ref, open);
  return (
    <div ref={ref}>
      Dialog
      {children}
    </div>
  );
}

async function show(open: boolean): Promise<void> {
  await act(async () => root.render(<Isolated open={open} />));
}

/** A sibling div beside the container, holding a button. */
function siblingWithButton(): HTMLDivElement {
  const sibling = document.createElement("div");
  const button = document.createElement("button");
  button.textContent = "Behind";
  sibling.append(button);
  document.body.append(sibling);
  built.push(sibling);
  return sibling;
}

/** A MutationObserver that records what it observes and whether it was disconnected. */
function installCountingObserver(): { targets: Node[]; disconnected: boolean }[] {
  const Original = globalThis.MutationObserver;
  const made: Counting[] = [];
  class Counting extends Original {
    targets: Node[] = [];
    disconnected = false;
    constructor(callback: MutationCallback) {
      super(callback);
      made.push(this);
    }
    override observe(target: Node, options?: MutationObserverInit): void {
      this.targets.push(target);
      super.observe(target, options);
    }
    override disconnect(): void {
      this.disconnected = true;
      super.disconnect();
    }
  }
  vi.stubGlobal("MutationObserver", Counting);
  return made;
}

/** Lets the mutation observers' callbacks run. */
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

describe("useInertOutside, when the page around an open dialog changes", () => {
  test("a sibling removed while the dialog is open is no longer inert", async () => {
    const sibling = siblingWithButton();
    await show(true);
    expect(sibling.hasAttribute("inert")).toBe(true);

    act(() => sibling.remove());
    await flush();

    expect(sibling.hasAttribute("inert")).toBe(false);
  });

  test("a removed sibling added back while open is inert again, and free after close", async () => {
    const sibling = siblingWithButton();
    await show(true);

    act(() => sibling.remove());
    await flush();
    act(() => document.body.append(sibling));
    await flush();
    expect(sibling.hasAttribute("inert")).toBe(true);

    await show(false);
    expect(sibling.hasAttribute("inert")).toBe(false);

    await show(true);
    await show(false);
    expect(sibling.hasAttribute("inert")).toBe(false);
  });

  test("a sibling moved while open stays inert, and is let go once on close", async () => {
    const a = siblingWithButton();
    const b = siblingWithButton();
    const parent = document.body;
    await show(true);

    act(() => {
      parent.insertBefore(b, a);
    });
    await flush();
    expect(a.hasAttribute("inert")).toBe(true);
    expect(b.hasAttribute("inert")).toBe(true);

    await show(false);
    expect(a.hasAttribute("inert")).toBe(false);
    expect(b.hasAttribute("inert")).toBe(false);

    await show(true);
    await show(false);
    expect(a.hasAttribute("inert")).toBe(false);
    expect(b.hasAttribute("inert")).toBe(false);
  });

  test("a quiet region moved while open is watched once", async () => {
    const made = installCountingObserver();
    const region = document.createElement("div");
    region.setAttribute("role", "status");
    region.textContent = "Saved";
    const parent = document.body;
    parent.append(region);
    built.push(region);
    await show(true);

    act(() => {
      region.remove();
      parent.append(region);
    });
    await flush();

    const watching = made.filter(
      (observer) => observer.targets.includes(region) && !observer.disconnected,
    );
    expect(watching).toHaveLength(1);
  });

  test("a quiet region that gains a control goes inert", async () => {
    const region = document.createElement("div");
    region.setAttribute("role", "status");
    region.textContent = "Could not refresh";
    document.body.append(region);
    built.push(region);
    await show(true);
    expect(region.hasAttribute("inert")).toBe(false);

    const button = document.createElement("button");
    button.textContent = "Try again";
    act(() => region.append(button));
    await flush();

    expect(region.hasAttribute("inert")).toBe(true);
  });

  // The container is the dialog's own parent, so its observer is made before
  // the body's and sees the addition before the body's sees the removal.
  test("a sibling moved from the body to beside the dialog stays inert, and is let go on close", async () => {
    const sibling = siblingWithButton();
    await show(true);
    expect(sibling.hasAttribute("inert")).toBe(true);

    act(() => container.append(sibling));
    await flush();
    expect(sibling.hasAttribute("inert")).toBe(true);

    await show(false);
    expect(sibling.hasAttribute("inert")).toBe(false);

    await show(true);
    expect(sibling.hasAttribute("inert")).toBe(true);
    await show(false);
    expect(sibling.hasAttribute("inert")).toBe(false);
  });

  test("a quiet region moved from the body to beside the dialog is still watched, once", async () => {
    const made = installCountingObserver();
    const region = document.createElement("div");
    region.setAttribute("role", "status");
    region.textContent = "Could not refresh";
    document.body.append(region);
    built.push(region);
    await show(true);

    act(() => container.append(region));
    await flush();
    const watching = made.filter(
      (observer) => observer.targets.includes(region) && !observer.disconnected,
    );
    expect(watching).toHaveLength(1);

    const button = document.createElement("button");
    button.textContent = "Try again";
    act(() => region.append(button));
    await flush();
    expect(region.hasAttribute("inert")).toBe(true);
  });

  test("under two nested dialogs, a removed sibling is let go by both, and each takes off only its own hold", async () => {
    const sibling = siblingWithButton();
    const render = (outer: boolean, inner: boolean) =>
      act(async () =>
        root.render(
          <Isolated open={outer}>
            <Isolated open={inner} />
          </Isolated>,
        ),
      );
    await render(true, true);
    expect(sibling.hasAttribute("inert")).toBe(true);

    act(() => sibling.remove());
    await flush();
    expect(sibling.hasAttribute("inert")).toBe(false);

    act(() => document.body.append(sibling));
    await flush();
    expect(sibling.hasAttribute("inert")).toBe(true);

    await render(true, false);
    expect(sibling.hasAttribute("inert")).toBe(true);

    await render(false, false);
    expect(sibling.hasAttribute("inert")).toBe(false);
  });
});
