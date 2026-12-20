import { describe, expect, it, vi } from "vitest";
import {
  applyPreviewSectionProps,
  documentPreviewIdentity,
  parseEditorToPreviewEvent,
  parseEditorToPreviewMessage,
  parsePreviewToEditorEnvelope,
  acceptedEditorCapabilities,
  parsePreviewToEditorEvent,
  parsePreviewToEditorMessage,
  postEditorToPreviewMessage,
  postPreviewToEditorMessage,
  type PreviewEditableNode,
  type PreviewStyleSnapshot,
} from "./preview-protocol";

const styleSnapshot: PreviewStyleSnapshot = {
  fontSize: "48px",
  lineHeight: "1",
  fontFamily: "sans-serif",
  fontWeight: "700",
  textAlign: "center",
  paddingTop: "0px",
  paddingBottom: "0px",
  paddingLeft: "0px",
  paddingRight: "0px",
  marginTop: "24px",
  marginBottom: "0px",
  marginLeft: "0px",
  marginRight: "0px",
  color: "rgb(28, 25, 23)",
  backgroundColor: "rgba(0, 0, 0, 0)",
  backgroundImage: "none",
  borderRadius: "0px",
  borderTopLeftRadius: "0px",
  borderTopRightRadius: "0px",
  borderBottomRightRadius: "0px",
  borderBottomLeftRadius: "0px",
  borderTopWidth: "0px",
  borderTopStyle: "none",
  borderTopColor: "rgb(28, 25, 23)",
  display: "block",
  flexDirection: "row",
  gap: "normal",
  width: "100px",
  height: "50px",
  minWidth: "0px",
  maxWidth: "none",
  minHeight: "0px",
  maxHeight: "none",
  boxSizing: "border-box",
  position: "static",
  top: "auto",
  left: "auto",
  zIndex: "auto",
  opacity: "1",
  overflow: "visible",
  transform: "none",
  alignItems: "normal",
  justifyContent: "normal",
};

const sectionPresentationToken = {
  workspaceKey: "store-1:theme-1",
  templateId: "template-page",
  routePath: "/about",
  sectionId: "hero",
  documentBasis: { kind: "existing", draftGeneration: 3 },
  overlayRevision: 4,
  presentationRevision: 8,
  operationId: "presentation-8",
} as const;

describe("preview protocol", () => {
  it("keeps a pong's reloading mark only when it is exactly true", () => {
    const pong = {
      type: "morph:storefront-preview-pong",
      heartbeatId: 7,
    } as const;

    expect(parsePreviewToEditorMessage({ ...pong, reloading: true })).toEqual({
      ...pong,
      reloading: true,
    });
    // Anything else is dropped; the pong is still taken as a pong.
    for (const reloading of [false, "yes", 1, null, {}]) {
      expect(parsePreviewToEditorMessage({ ...pong, reloading })).toEqual(pong);
    }
    expect(parsePreviewToEditorMessage(pong)).toEqual(pong);
    expect(
      Object.keys(
        parsePreviewToEditorMessage({ ...pong, reloading: false }) ?? {},
      ),
    ).not.toContain("reloading");
  });

  it("accepts bounded preview liveness probes and responses", () => {
    const ping = {
      type: "morph:storefront-preview-ping",
      heartbeatId: 7,
    } as const;
    const pong = {
      type: "morph:storefront-preview-pong",
      heartbeatId: 7,
    } as const;

    expect(parseEditorToPreviewMessage(ping)).toEqual(ping);
    expect(parsePreviewToEditorMessage(pong)).toEqual(pong);
    expect(
      parseEditorToPreviewMessage({ ...ping, heartbeatId: -1 }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({
        ...pong,
        heartbeatId: Number.MAX_SAFE_INTEGER + 1,
      }),
    ).toBeNull();
  });

  it("accepts a bounded theme workspace update", () => {
    expect(
      parseEditorToPreviewMessage({
        type: "morph:storefront-preview-update-theme-files",
        files: [
          { path: "src/components/Hero.tsx", content: "export default 1" },
        ],
        styleRevision: 4,
        sourceGeneration: 2,
      }),
    ).toEqual({
      type: "morph:storefront-preview-update-theme-files",
      files: [{ path: "src/components/Hero.tsx", content: "export default 1" }],
      styleRevision: 4,
      sourceGeneration: 2,
    });
    expect(
      parseEditorToPreviewMessage({
        type: "morph:storefront-preview-update-theme-files",
        files: [
          { path: "src/components/Hero.tsx", content: "export default 2" },
        ],
        styleRevision: 5,
        renderDocument: false,
      }),
    ).toEqual({
      type: "morph:storefront-preview-update-theme-files",
      files: [{ path: "src/components/Hero.tsx", content: "export default 2" }],
      styleRevision: 5,
      renderDocument: false,
    });
    expect(
      parseEditorToPreviewMessage({
        type: "morph:storefront-preview-reset-selection-style-preview",
      }),
    ).toEqual({
      type: "morph:storefront-preview-reset-selection-style-preview",
    });
  });

  it("accepts only bounded catalog requests and JSON responses", () => {
    const request = {
      type: "morph:storefront-preview-catalog-request",
      requestId: 4,
      page: 2,
      handle: "linen-shirt",
    } as const;
    const response = {
      type: "morph:storefront-preview-catalog-response",
      requestId: 4,
      ok: true,
      status: 200,
      body: { products: [], pagination: { page: 2 } },
    } as const;

    expect(parsePreviewToEditorMessage(request)).toEqual(request);
    expect(parseEditorToPreviewMessage(response)).toEqual(response);
    expect(
      parsePreviewToEditorMessage({ ...request, page: 10_001 }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({ ...request, handle: "x".repeat(201) }),
    ).toBeNull();
    expect(
      parseEditorToPreviewMessage({ ...response, body: new Date() }),
    ).toBeNull();
    expect(
      parseEditorToPreviewMessage({
        ...response,
        body: { image: "x".repeat(16 * 1024 * 1024 + 1) },
      }),
    ).toBeNull();
    expect(parseEditorToPreviewMessage({ ...response, status: 99 })).toBeNull();
  });

  it("accepts a content refresh that carries no content", () => {
    expect(
      parseEditorToPreviewMessage({
        type: "morph:storefront-preview-refresh-content",
      }),
    ).toEqual({ type: "morph:storefront-preview-refresh-content" });
    // Anything sent beside it is not passed on: the page reads its content
    // where it always does, never from this message.
    expect(
      parseEditorToPreviewMessage({
        type: "morph:storefront-preview-refresh-content",
        slots: { hero: { title: "injected" } },
      }),
    ).toEqual({ type: "morph:storefront-preview-refresh-content" });
  });

  it("accepts a bounded in-place route change", () => {
    const message = {
      type: "morph:storefront-preview-set-route",
      templateId: "template-page",
      routePath: "/about",
    } as const;
    expect(parseEditorToPreviewMessage(message)).toEqual(message);
    expect(
      parseEditorToPreviewMessage({
        ...message,
        routePath: "x".repeat(501),
      }),
    ).toBeNull();
    expect(
      parseEditorToPreviewMessage({ ...message, routePath: null }),
    ).toEqual({ ...message, routePath: null });
  });

  it("accepts bounded selection restore targets and rejects malformed ones", () => {
    const message = {
      type: "morph:storefront-preview-set-selection-mode",
      enabled: true,
      restoreTarget: {
        sectionId: "hero",
        nodeId: "hero-heading",
        fieldPath: "items.0.heading",
        elementKey: "heading",
        fieldKey: "heading",
        isSection: false,
      },
    };
    expect(parseEditorToPreviewMessage(message)).toEqual(message);
    expect(
      parseEditorToPreviewMessage({
        ...message,
        restoreTarget: { sectionId: "hero", nodeId: "x".repeat(201) },
      }),
    ).toBeNull();
    expect(
      parseEditorToPreviewMessage({
        ...message,
        restoreTarget: { sectionId: "hero" },
      }),
    ).toBeNull();

    const sectionSync = {
      type: "morph:storefront-preview-set-section",
      sectionId: "newsletter",
      restoreTarget: {
        sectionId: "newsletter",
        nodeId: "newsletter-title",
        fieldPath: "title",
        elementKey: "title",
        fieldKey: "title",
        isSection: false,
      },
      selectionRevision: 6,
    } as const;
    expect(parseEditorToPreviewMessage(sectionSync)).toEqual(sectionSync);
    expect(
      parseEditorToPreviewMessage({
        ...sectionSync,
        selectionRevision: -1,
      }),
    ).toBeNull();
  });

  it("accepts a bounded editable structure and rejects ambiguous parent links", () => {
    const nodes = [
      {
        id: "hero:node:content",
        parentId: null,
        sectionId: "hero",
        label: "Content",
        kind: "container",
        tagName: "div",
        htmlId: "hero-content",
        target: {
          sectionId: "hero",
          nodeId: "content",
          isSection: false,
        },
      },
      {
        id: "hero:node:heading",
        parentId: "hero:node:content",
        sectionId: "hero",
        label: "Heading",
        kind: "heading",
        tagName: "h1",
        target: {
          sectionId: "hero",
          nodeId: "heading",
          fieldPath: "heading",
          isSection: false,
        },
      },
    ] as const;

    expect(
      parseEditorToPreviewMessage({
        type: "morph:storefront-preview-request-structure",
      }),
    ).toEqual({ type: "morph:storefront-preview-request-structure" });
    expect(
      parsePreviewToEditorMessage({
        type: "morph:storefront-preview-structure",
        nodes,
      }),
    ).toEqual({ type: "morph:storefront-preview-structure", nodes });
    // The route the page was on when it reported travels with the nodes.
    expect(
      parsePreviewToEditorMessage({
        type: "morph:storefront-preview-structure",
        nodes,
        routePath: "/products/$slug",
      }),
    ).toEqual({
      type: "morph:storefront-preview-structure",
      nodes,
      routePath: "/products/$slug",
    });
    expect(
      parsePreviewToEditorMessage({
        type: "morph:storefront-preview-structure",
        nodes,
        routePath: "javascript:alert(1)",
      }),
    ).toBeNull();
    expect(
      (
        parsePreviewToEditorMessage({
          type: "morph:storefront-preview-structure",
          nodes,
        }) as { nodes: readonly PreviewEditableNode[] }
      ).nodes[0]?.htmlId,
    ).toBe("hero-content");
    expect(
      parsePreviewToEditorMessage({
        type: "morph:storefront-preview-structure",
        nodes: [nodes[0], { ...nodes[1], parentId: "missing-parent" }],
      }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({
        type: "morph:storefront-preview-structure",
        nodes: [
          { ...nodes[0], parentId: nodes[1].id },
          { ...nodes[1], parentId: nodes[0].id },
        ],
      }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({
        type: "morph:storefront-preview-structure",
        nodes: [
          {
            ...nodes[0],
            target: { sectionId: "hero", isSection: true },
          },
        ],
      }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({
        type: "morph:storefront-preview-structure",
        nodes: Array.from({ length: 501 }, (_, index) => ({
          ...nodes[0],
          id: `node-${index}`,
        })),
      }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({
        type: "morph:storefront-preview-structure",
        nodes: [{ ...nodes[0], tagName: "DIV onclick=alert(1)" }],
      }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({
        type: "morph:storefront-preview-structure",
        nodes: [{ ...nodes[0], htmlId: "x".repeat(201) }],
      }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({
        type: "morph:storefront-preview-structure",
        nodes: [{ ...nodes[0], htmlId: "" }],
      }),
    ).toBeNull();
  });

  it("accepts only supported spacing overlay modes", () => {
    expect(
      parseEditorToPreviewMessage({
        type: "morph:storefront-preview-set-spacing-overlay",
        mode: "selected",
      }),
    ).toEqual({
      type: "morph:storefront-preview-set-spacing-overlay",
      mode: "selected",
    });
    expect(
      parseEditorToPreviewMessage({
        type: "morph:storefront-preview-set-spacing-overlay",
        mode: "everything",
      }),
    ).toBeNull();
  });

  it("rejects malformed or unbounded editor messages", () => {
    expect(
      parseEditorToPreviewMessage({
        type: "morph:storefront-preview-update-theme-files",
        files: [{ path: 12, content: "invalid" }],
        styleRevision: 1,
      }),
    ).toBeNull();
    expect(
      parseEditorToPreviewMessage({
        type: "morph:storefront-preview-update-selection-field",
        fieldKey: "heading",
        fieldPath: null,
        value: "x".repeat(10_001),
      }),
    ).toBeNull();
  });

  it("narrows a selection response and rejects invalid style payloads", () => {
    const selection = {
      type: "morph:storefront-preview-select-section",
      sectionId: "hero",
      componentType: "heading",
      kind: "text",
      sourceFilePath: "src/components/Hero.tsx",
      elementKey: "heading",
      fieldKey: "heading",
      field: "heading",
      fieldPath: "heading",
      selectionRevision: 4,
      descendantFields: [{ fieldKey: "description", fieldPath: "description" }],
      tagName: "h1",
      role: null,
      inputType: null,
      styleRevision: 3,
      className: "text-4xl",
      isSection: false,
      inspectorOverride: null,
      computedStyle: styleSnapshot,
      parentComputedStyle: null,
      sectionComputedStyle: null,
    };
    expect(parsePreviewToEditorMessage(selection)).toMatchObject({
      kind: "text",
      styleRevision: 3,
      descendantFields: [{ fieldKey: "description", fieldPath: "description" }],
      selectionRevision: 4,
    });
    for (const bindingState of [
      "cms-field",
      "not-cms",
      "untraced",
      "derived",
    ] as const) {
      expect(
        parsePreviewToEditorMessage({ ...selection, bindingState }),
      ).toMatchObject({ bindingState });
    }
    expect(
      parsePreviewToEditorMessage({ ...selection, bindingState: "writeable" }),
    ).toBeNull();
    // Rendered text is not a field's value: a Theme's content() may change
    // it on the way to the page. The editor is not told it, so nothing can
    // take it for the stored value.
    expect(
      parsePreviewToEditorMessage({
        ...selection,
        contentValue: "Rendered heading",
      }),
    ).not.toHaveProperty("contentValue");
    expect(
      parsePreviewToEditorMessage({
        ...selection,
        computedStyle: { ...styleSnapshot, fontSize: 48 },
      }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({
        ...selection,
        computedStyle: { ...styleSnapshot, marginTop: undefined },
      }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({
        ...selection,
        descendantFields: [{ fieldKey: "heading", fieldPath: 12 }],
      }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({
        ...selection,
        descendantFields: Array.from({ length: 101 }, (_, index) => ({
          fieldKey: `field-${index}`,
          fieldPath: `field-${index}`,
        })),
      }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({ ...selection, selectionRevision: -1 }),
    ).toBeNull();
  });

  it("accepts only bounded, distinct sibling reorder identities", () => {
    const message = {
      type: "morph:storefront-preview-commit-sibling-reorder",
      sectionId: "hero",
      sourceFilePath: "src/components/Hero.tsx",
      draggedNodeId: "hero-heading",
      targetNodeId: "hero-copy",
    };

    expect(parsePreviewToEditorMessage(message)).toEqual(message);
    expect(
      parsePreviewToEditorMessage({
        ...message,
        targetNodeId: message.draggedNodeId,
      }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({
        ...message,
        sourceFilePath: "x".repeat(1_001),
      }),
    ).toBeNull();
  });

  it("accepts a bounded notice that inline editing was refused", () => {
    const message = {
      type: "morph:storefront-preview-inline-text-refused",
      sectionId: "hero",
      fieldPath: "items.0.title",
    };
    expect(parsePreviewToEditorMessage(message)).toEqual(message);
    expect(
      parsePreviewToEditorMessage({ ...message, fieldPath: "" }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({ ...message, sectionId: "x".repeat(101) }),
    ).toBeNull();
  });

  it("accepts only a bounded inline text commit", () => {
    const message = {
      type: "morph:storefront-preview-commit-inline-text",
      sectionId: "hero",
      fieldKey: "heading",
      fieldPath: "content.heading",
      value: "Edited in the canvas",
      originalValue: "Stored heading",
    };

    expect(parsePreviewToEditorMessage(message)).toEqual(message);
    // Without the text it started from, the editor cannot tell an edit of the
    // field from typing over text the Theme changed on its way to the page.
    const { originalValue: _originalValue, ...unanchored } = message;
    expect(parsePreviewToEditorMessage(unanchored)).toBeNull();
    expect(
      parsePreviewToEditorMessage({
        ...message,
        originalValue: "x".repeat(10_001),
      }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({ ...message, sectionId: "x".repeat(101) }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({ ...message, fieldKey: "x".repeat(201) }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({ ...message, fieldPath: "x".repeat(501) }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({ ...message, value: "x".repeat(10_001) }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({ ...message, value: { html: "<b>x</b>" } }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({ ...message, fieldPath: "" }),
    ).toBeNull();
  });

  it("accepts a drag autoscroll report only with a usable pointer", () => {
    const message = {
      type: "morph:storefront-preview-drag-autoscroll",
      phase: "move",
      clientX: 320,
      clientY: 940,
    };

    expect(parsePreviewToEditorMessage(message)).toEqual(message);
    expect(
      parsePreviewToEditorMessage({ ...message, phase: "end" }),
    ).toMatchObject({ phase: "end" });
    // A pointer that is not a finite number would drive the scroll loop off
    // the canvas rather than towards it.
    expect(
      parsePreviewToEditorMessage({ ...message, clientY: Number.NaN }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({ ...message, clientX: "320" }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({ ...message, phase: "start" }),
    ).toBeNull();
  });

  it("accepts only bounded, distinct section reorder identities", () => {
    const message = {
      type: "morph:storefront-preview-commit-section-reorder",
      draggedSectionId: "starter-hero",
      targetSectionId: "promo",
    };

    expect(parsePreviewToEditorMessage(message)).toEqual(message);
    // Dropping a section on itself is not a reorder, and an unbounded identity
    // is not one this editor authored.
    expect(
      parsePreviewToEditorMessage({
        ...message,
        targetSectionId: message.draggedSectionId,
      }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({
        ...message,
        draggedSectionId: "x".repeat(101),
      }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({ ...message, targetSectionId: 7 }),
    ).toBeNull();
  });

  it("accepts only bounded, distinct array item reorder paths", () => {
    const message = {
      type: "morph:storefront-preview-commit-array-item-reorder",
      sectionId: "principles",
      draggedFieldPath: "items.0",
      targetFieldPath: "items.2",
    };

    expect(parsePreviewToEditorMessage(message)).toEqual(message);
    expect(
      parsePreviewToEditorMessage({
        ...message,
        targetFieldPath: message.draggedFieldPath,
      }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({
        ...message,
        targetFieldPath: "x".repeat(501),
      }),
    ).toBeNull();
  });

  it("accepts a bounded selection field path restoration", () => {
    const message = {
      type: "morph:storefront-preview-set-selection-field-path",
      sectionId: "principles",
      fieldPath: "items.0",
    };

    expect(parseEditorToPreviewMessage(message)).toEqual(message);
    expect(
      parseEditorToPreviewMessage({
        ...message,
        fieldPath: "x".repeat(501),
      }),
    ).toBeNull();
  });

  it("accepts JSON section props and rejects non-serializable values", () => {
    expect(
      parseEditorToPreviewMessage({
        type: "morph:storefront-preview-update-section-props",
        sectionId: "hero",
        props: { heading: "Hello", nested: { enabled: true } },
      }),
    ).toMatchObject({ sectionId: "hero" });
    expect(
      parseEditorToPreviewMessage({
        type: "morph:storefront-preview-update-section-props",
        sectionId: "hero",
        props: { invalid: Number.NaN },
      }),
    ).toBeNull();
  });

  it("carries a bounded section presentation token while keeping legacy updates readable", () => {
    const update = {
      type: "morph:storefront-preview-update-section-props",
      sectionId: "hero",
      props: { heading: "Hello" },
      presentationToken: sectionPresentationToken,
    } as const;
    expect(parseEditorToPreviewMessage(update)).toMatchObject(update);
    expect(
      parseEditorToPreviewMessage({ ...update, sectionId: "another-section" }),
    ).toBeNull();
    expect(
      parseEditorToPreviewMessage({
        ...update,
        presentationToken: {
          ...sectionPresentationToken,
          documentBasis: { kind: "existing", draftGeneration: 0 },
        },
      }),
    ).toBeNull();
    expect(
      parseEditorToPreviewMessage({
        ...update,
        presentationToken: {
          ...sectionPresentationToken,
          routePath: "about",
        },
      }),
    ).toBeNull();
    expect(
      parseEditorToPreviewMessage({
        type: update.type,
        sectionId: update.sectionId,
        props: update.props,
      }),
    ).toMatchObject({
      type: update.type,
      sectionId: update.sectionId,
      props: update.props,
    });
  });

  it("accepts only a matching section presentation acknowledgement", () => {
    const ack = {
      type: "morph:storefront-preview-section-presentation-ack",
      operationId: sectionPresentationToken.operationId,
      token: sectionPresentationToken,
      status: "applied",
    } as const;
    expect(parsePreviewToEditorMessage(ack)).toEqual(ack);
    expect(
      parsePreviewToEditorMessage({
        ...ack,
        operationId: "another-operation",
      }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({
        ...ack,
        status: "not-applied",
      }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({
        ...ack,
        status: "not-applied",
        reason: "superseded",
      }),
    ).toMatchObject({ status: "not-applied", reason: "superseded" });
    expect(
      parsePreviewToEditorMessage({
        ...ack,
        status: "applied",
        reason: "superseded",
      }),
    ).toBeNull();
  });

  it("carries keys to remove, so a reset shows the component default", () => {
    const message = {
      type: "morph:storefront-preview-update-section-props",
      sectionId: "hero",
      props: {},
      resetKeys: ["heading"],
    };
    expect(parseEditorToPreviewMessage(message)).toEqual(message);
    expect(
      parseEditorToPreviewMessage({ ...message, resetKeys: "heading" }),
    ).toBeNull();
    expect(
      parseEditorToPreviewMessage({ ...message, resetKeys: [42] }),
    ).toBeNull();
    expect(
      parseEditorToPreviewMessage({
        ...message,
        resetKeys: Array.from({ length: 101 }, (_, index) => `k${index}`),
      }),
    ).toBeNull();
  });

  it("removes reset keys after merging the rest", () => {
    const document = {
      sections: [{ id: "hero", props: { heading: "Mine", eyebrow: "New" } }],
    };
    expect(
      applyPreviewSectionProps(document, {
        sectionId: "hero",
        props: { eyebrow: "Newer" },
        resetKeys: ["heading"],
      }).document.sections[0]?.props,
    ).toEqual({ eyebrow: "Newer" });
  });

  it("requires a bounded revision on preview size requests and responses", () => {
    expect(
      parseEditorToPreviewMessage({
        type: "morph:storefront-preview-request-size",
        measurementRevision: 12,
      }),
    ).toEqual({
      type: "morph:storefront-preview-request-size",
      measurementRevision: 12,
    });
    expect(
      parseEditorToPreviewMessage({
        type: "morph:storefront-preview-request-size",
      }),
    ).toBeNull();
    expect(
      parsePreviewToEditorMessage({
        type: "morph:storefront-preview-size",
        height: 900,
        measurementRevision: 12,
      }),
    ).toEqual({
      type: "morph:storefront-preview-size",
      height: 900,
      measurementRevision: 12,
    });
    expect(
      parsePreviewToEditorMessage({
        type: "morph:storefront-preview-size",
        height: 900,
        measurementRevision: -1,
      }),
    ).toBeNull();
  });

  it("requires the exact origin, source, and preview session", () => {
    const source = {} as Window;
    const data = {
      type: "morph:storefront-preview-request-size",
      measurementRevision: 7,
      previewSession: "11111111-1111-4111-8111-111111111111",
    };
    const event = {
      origin: "https://preview.example.net",
      source,
      data,
    } as MessageEvent<unknown>;
    const security = {
      expectedOrigin: "https://preview.example.net",
      expectedSource: source,
      previewSession: "11111111-1111-4111-8111-111111111111",
    };

    expect(parseEditorToPreviewEvent(event, security)).toEqual({
      type: "morph:storefront-preview-request-size",
      measurementRevision: 7,
    });
    expect(
      parseEditorToPreviewEvent(event, {
        ...security,
        expectedOrigin: "https://attacker.example",
      }),
    ).toBeNull();
    expect(
      parseEditorToPreviewEvent(event, {
        ...security,
        expectedSource: {} as Window,
      }),
    ).toBeNull();
    expect(
      parseEditorToPreviewEvent(event, {
        ...security,
        previewSession: "22222222-2222-4222-8222-222222222222",
      }),
    ).toBeNull();
    expect(
      parseEditorToPreviewEvent(
        { ...event, data: { type: data.type } } as MessageEvent<unknown>,
        security,
      ),
    ).toBeNull();

    expect(
      parsePreviewToEditorEvent(
        {
          ...event,
          data: {
            type: "morph:storefront-preview-ready",
            previewSession: data.previewSession,
          },
        } as MessageEvent<unknown>,
        security,
      ),
    ).toEqual({ type: "morph:storefront-preview-ready" });
  });

  it("posts a session-bound message only to the configured origin", () => {
    const postMessage = vi.fn();
    postEditorToPreviewMessage(
      { postMessage } as unknown as Window,
      {
        type: "morph:storefront-preview-request-size",
        measurementRevision: 3,
      },
      {
        targetOrigin: "https://preview.example.net",
        previewSession: "11111111-1111-4111-8111-111111111111",
      },
    );
    expect(postMessage).toHaveBeenCalledWith(
      {
        type: "morph:storefront-preview-request-size",
        measurementRevision: 3,
        previewSession: "11111111-1111-4111-8111-111111111111",
      },
      "https://preview.example.net",
    );

    postMessage.mockClear();
    postEditorToPreviewMessage(
      { postMessage } as unknown as Window,
      {
        type: "morph:storefront-preview-request-size",
        measurementRevision: 4,
      },
      {
        targetOrigin: "*",
        previewSession: "11111111-1111-4111-8111-111111111111",
      },
    );
    expect(postMessage).not.toHaveBeenCalled();
  });
});

describe("live style preview carries the source position", () => {
  it("accepts and forwards a source position with the style update", () => {
    // An unmarked element's targetElement is only "line:column", which matches
    // no DOM attribute; without the full position the preview cannot find the
    // element and a dragged control shows no live feedback.
    const parsed = parseEditorToPreviewMessage({
      type: "morph:storefront-preview-update-selection-style",
      styles: { color: "red" },
      targetElement: "10:7",
      sourceLocation: "src/components/Promo.tsx:10:7",
    });

    expect(parsed).toMatchObject({
      targetElement: "10:7",
      sourceLocation: "src/components/Promo.tsx:10:7",
    });
  });

  it("still accepts a message with no source position", () => {
    const parsed = parseEditorToPreviewMessage({
      type: "morph:storefront-preview-update-selection-style",
      styles: { color: "red" },
      targetElement: "hero-heading",
    });
    expect(parsed).toMatchObject({
      targetElement: "hero-heading",
      sourceLocation: null,
    });
  });

  it("refuses an oversized source position", () => {
    expect(
      parseEditorToPreviewMessage({
        type: "morph:storefront-preview-update-selection-style",
        styles: { color: "red" },
        targetElement: "10:7",
        sourceLocation: "a".repeat(401),
      }),
    ).toBeNull();
  });
});

describe("structure nodes identified only by source position", () => {
  const node = (overrides: Record<string, unknown> = {}) => ({
    id: "src/components/Header.tsx:loc:src/components/Header.tsx:11:7",
    parentId: null,
    sectionId: "src/components/Header.tsx",
    label: "Nav",
    kind: "navigation",
    tagName: "nav",
    target: {
      sectionId: "src/components/Header.tsx",
      sourceLocation: "src/components/Header.tsx:11:7",
      isSection: false,
    },
    ...overrides,
  });

  it("accepts a node whose only identity is where it came from in source", () => {
    // A component with no authored markers produces exactly this. Rejecting it
    // failed the whole message — one marker-free element made the entire
    // structure unusable, and the panel silently kept the last one it had
    // accepted, so the tree showed a Theme that no longer existed.
    const parsed = parsePreviewToEditorMessage({
      type: "morph:storefront-preview-structure",
      nodes: [node()],
    });

    expect(parsed).not.toBeNull();
    expect((parsed as any).nodes).toHaveLength(1);
  });

  it("carries the source position through to the restore target", () => {
    // Accepting it but dropping it would leave the element with nothing to
    // restore its selection by after a re-render.
    const parsed: any = parsePreviewToEditorMessage({
      type: "morph:storefront-preview-structure",
      nodes: [node()],
    });

    expect(parsed.nodes[0].target.sourceLocation).toBe(
      "src/components/Header.tsx:11:7",
    );
  });

  it("still rejects a node that identifies nothing at all", () => {
    const parsed = parsePreviewToEditorMessage({
      type: "morph:storefront-preview-structure",
      nodes: [
        node({
          target: { sectionId: "src/components/Header.tsx", isSection: false },
        }),
      ],
    });

    expect(parsed).toBeNull();
  });

  it("rejects an implausibly long source position", () => {
    const parsed = parsePreviewToEditorMessage({
      type: "morph:storefront-preview-structure",
      nodes: [
        node({
          target: {
            sectionId: "src/components/Header.tsx",
            sourceLocation: "x".repeat(501),
            isSection: false,
          },
        }),
      ],
    });

    expect(parsed).toBeNull();
  });
});

describe("stable identity on a structure node", () => {
  const withIdentity = (stableId?: unknown) => ({
    type: "morph:storefront-preview-structure",
    nodes: [
      {
        id: "hero:node:hero-heading",
        parentId: null,
        sectionId: "hero",
        label: "Heading",
        kind: "heading",
        tagName: "h1",
        ...(stableId === undefined ? {} : { stableId }),
        target: { sectionId: "hero", nodeId: "hero-heading", isSection: false },
      },
    ],
  });

  it("carries the identity through so the panel can mark it", () => {
    // Only an element with an identity that survives edits can carry a style
    // bound to one instance, so which elements have one is worth showing.
    const parsed: any = parsePreviewToEditorMessage(
      withIdentity("hero-heading"),
    );

    expect(parsed.nodes[0].stableId).toBe("hero-heading");
  });

  it("accepts a node with no identity at all", () => {
    const parsed: any = parsePreviewToEditorMessage(withIdentity());

    expect(parsed).not.toBeNull();
    expect(parsed.nodes[0].stableId).toBeUndefined();
  });

  it("rejects an identity that is not a bounded string", () => {
    expect(parsePreviewToEditorMessage(withIdentity(42))).toBeNull();
    expect(
      parsePreviewToEditorMessage(withIdentity("x".repeat(201))),
    ).toBeNull();
  });
});

describe("applying a live content edit to the previewed page", () => {
  const document = {
    version: 1 as const,
    sections: [
      { id: "starter-header", enabled: true, props: { storeName: "Old" } },
      { id: "starter-hero", enabled: true, props: { heading: "Hi" } },
    ],
  };

  it("merges the new props into the named section", () => {
    const applied = applyPreviewSectionProps(document, {
      sectionId: "starter-header",
      props: { storeName: "New" },
    });

    expect(applied.matched).toBe(true);
    expect(applied.document.sections[0]?.props).toEqual({ storeName: "New" });
  });

  it("leaves the other sections alone", () => {
    const applied = applyPreviewSectionProps(document, {
      sectionId: "starter-header",
      props: { storeName: "New" },
    });

    expect(applied.document.sections[1]).toBe(document.sections[1]);
  });

  it("reports an edit addressed to a section this page does not hold", () => {
    // A `map` that matches nothing looks exactly like one that matched and
    // changed nothing, which is how a header edit came to update the panel and
    // not the canvas with nothing reporting a problem.
    const applied = applyPreviewSectionProps(document, {
      sectionId: "starter-footer",
      props: { storeName: "New" },
    });

    expect(applied.matched).toBe(false);
    expect(applied.document).toBe(document);
  });

  it("carries a visibility change without props", () => {
    const applied = applyPreviewSectionProps(document, {
      sectionId: "starter-hero",
      enabled: false,
    });

    expect(applied.document.sections[1]?.enabled).toBe(false);
    expect(applied.document.sections[1]?.props).toEqual({ heading: "Hi" });
  });
});

describe("opening a deleted file's history from the canvas", () => {
  /**
   * The gap a deleted component leaves is rendered inside the preview, and the
   * history that undoes the deletion lives in the editor. This message is the
   * only thing joining them, and a type the validator does not know is dropped
   * whole and in silence — so the click would simply do nothing.
   */
  it("accepts a bounded path", () => {
    expect(
      parsePreviewToEditorMessage({
        type: "morph:storefront-preview-open-file-history",
        path: "src/components/Footer.tsx",
      }),
    ).toEqual({
      type: "morph:storefront-preview-open-file-history",
      path: "src/components/Footer.tsx",
    });
  });

  it("refuses an empty path", () => {
    expect(
      parsePreviewToEditorMessage({
        type: "morph:storefront-preview-open-file-history",
        path: "",
      }),
    ).toBeNull();
  });

  it("refuses a path long enough to be an attack rather than a file", () => {
    expect(
      parsePreviewToEditorMessage({
        type: "morph:storefront-preview-open-file-history",
        path: "a".repeat(1_001),
      }),
    ).toBeNull();
  });

  it("refuses a path that is not a string", () => {
    expect(
      parsePreviewToEditorMessage({
        type: "morph:storefront-preview-open-file-history",
        path: { toString: () => "src/components/Footer.tsx" },
      }),
    ).toBeNull();
  });
});

describe("an inline edit left open on the page", () => {
  it("is reported open or closed, and nothing else", () => {
    const open = { type: "morph:storefront-preview-inline-text-editing", editing: true };
    expect(parsePreviewToEditorMessage(open)).toEqual(open);
    expect(
      parsePreviewToEditorMessage({ ...open, editing: "yes" }),
    ).toBeNull();
  });

  it("is ended at the editor's request, kept or put back, naming the request", () => {
    const finish = {
      type: "morph:storefront-preview-finish-inline-text",
      commit: false,
      requestId: 4,
    };
    expect(parseEditorToPreviewMessage(finish)).toEqual(finish);
    expect(parseEditorToPreviewMessage({ ...finish, commit: 1 })).toBeNull();
    const { requestId: _omitted, ...unnamed } = finish;
    expect(parseEditorToPreviewMessage(unnamed)).toBeNull();
  });

  it("carries the request a commit answers back as a number, or nothing", () => {
    const commit = {
      type: "morph:storefront-preview-commit-inline-text",
      sectionId: "hero",
      fieldKey: "heading",
      fieldPath: "heading",
      value: "Typed",
      originalValue: "Stored",
    };
    expect(parsePreviewToEditorMessage(commit)).toEqual(commit);
    expect(
      parsePreviewToEditorMessage({ ...commit, finishRequestId: 4 }),
    ).toEqual({ ...commit, finishRequestId: 4 });
    expect(
      parsePreviewToEditorMessage({ ...commit, finishRequestId: "4" }),
    ).toBeNull();
  });
});

describe("the page confirming the route it was asked for", () => {
  const setRoute = {
    type: "morph:storefront-preview-set-route",
    templateId: "template-page",
    routePath: "/inline-reload-defer",
  } as const;

  it("carries the request id a set-route is answered with", () => {
    expect(
      parseEditorToPreviewMessage({ ...setRoute, routeRequestId: 7 }),
    ).toEqual({ ...setRoute, routeRequestId: 7 });
    // Without one, as an editor from before the answer sends it.
    expect(parseEditorToPreviewMessage(setRoute)).toEqual(setRoute);
    for (const routeRequestId of [-1, 1.5, "7", null]) {
      expect(
        parseEditorToPreviewMessage({ ...setRoute, routeRequestId }),
      ).toBeNull();
    }
  });

  it("accepts the answer naming the route the router matched", () => {
    const answer = {
      type: "morph:storefront-preview-route-applied",
      routeRequestId: 7,
      routePath: "/products/$slug",
    } as const;
    expect(parsePreviewToEditorMessage(answer)).toEqual(answer);
  });

  it("accepts null, which says the page has no router", () => {
    const answer = {
      type: "morph:storefront-preview-route-applied",
      routeRequestId: 0,
      routePath: null,
    } as const;
    expect(parsePreviewToEditorMessage(answer)).toEqual(answer);
  });

  it("passes on that the route asked for is not in the router's tree, and nothing else under that name", () => {
    const answer = {
      type: "morph:storefront-preview-route-applied",
      routeRequestId: 7,
      routePath: "/",
      status: "applied",
    } as const;
    expect(
      parsePreviewToEditorMessage({ ...answer, routeMatched: false }),
    ).toEqual({ ...answer, routeMatched: false });
    // Only false says anything: a matched route is said by saying nothing.
    for (const routeMatched of [true, null, 0, "false", {}]) {
      expect(parsePreviewToEditorMessage({ ...answer, routeMatched })).toEqual(
        answer,
      );
    }
  });

  it("refuses an answer with no request id or no stated route", () => {
    const answer = {
      type: "morph:storefront-preview-route-applied",
      routeRequestId: 7,
      routePath: "/about",
    };
    for (const routeRequestId of [undefined, -1, 1.5, "7"]) {
      expect(
        parsePreviewToEditorMessage({ ...answer, routeRequestId }),
      ).toBeNull();
    }
    for (const routePath of [undefined, "", "about", "javascript:alert(1)", `/${"x".repeat(512)}`]) {
      expect(parsePreviewToEditorMessage({ ...answer, routePath })).toBeNull();
    }
  });
});

/**
 * `update-selection-field` names the section it is for, and the frame says on
 * `ready` that it reads that name (`selection-field-section`). A message
 * without the name is refused rather than applied to whatever the frame has
 * selected; a frame that does not say it reads the name is not sent one.
 */
describe("a selection-field message names its section", () => {
  const field = {
    type: "morph:storefront-preview-update-selection-field",
    sectionId: "hero",
    fieldKey: "heading",
    fieldPath: "heading",
    value: "Typed",
  } as const;

  it("P1: keeps the section it names", () => {
    expect(parseEditorToPreviewMessage(field)).toEqual(field);
  });

  it("P2: refuses one that names no section", () => {
    const { sectionId: _omitted, ...withoutSection } = field;
    expect(parseEditorToPreviewMessage(withoutSection)).toBeNull();
  });

  it("P3: refuses a section that is not a bounded, non-empty string", () => {
    for (const sectionId of [null, 7, "", "x".repeat(101), {}, ["hero"]]) {
      expect(parseEditorToPreviewMessage({ ...field, sectionId })).toBeNull();
    }
    expect(
      parseEditorToPreviewMessage({ ...field, sectionId: "x".repeat(100) }),
    ).toEqual({ ...field, sectionId: "x".repeat(100) });
  });

  it("P5: refuses the shape an editor without the field sends", () => {
    expect(
      parseEditorToPreviewMessage({
        type: "morph:storefront-preview-update-selection-field",
        fieldKey: "heading",
        fieldPath: null,
        value: "Typed",
      }),
    ).toBeNull();
  });
});

describe("what a frame says it can do on ready", () => {
  const ready = { type: "morph:storefront-preview-ready" } as const;

  it("P4: keeps the known capabilities a ready names", () => {
    expect(
      parsePreviewToEditorMessage({
        ...ready,
        capabilities: [
          "selection-field-section",
          "section-presentation-ack-v1",
        ],
      }),
    ).toEqual({
      ...ready,
      capabilities: [
        "selection-field-section",
        "section-presentation-ack-v1",
      ],
    });
  });

  it("P4: drops unknown tokens and repeats, and reads absent as none", () => {
    expect(
      parsePreviewToEditorMessage({
        ...ready,
        capabilities: ["future-thing", "selection-field-section", "selection-field-section"],
      }),
    ).toEqual({ ...ready, capabilities: ["selection-field-section"] });
    expect(parsePreviewToEditorMessage(ready)).toEqual(ready);
    expect(
      parsePreviewToEditorMessage({ ...ready, capabilities: ["future-thing"] }),
    ).toEqual(ready);
  });

  it("P4: reads a malformed or oversized list as none, and keeps the ready", () => {
    for (const capabilities of [
      "selection-field-section",
      { 0: "selection-field-section" },
      ["selection-field-section", 7],
      ["x".repeat(65)],
      Array.from({ length: 17 }, () => "selection-field-section"),
    ]) {
      expect(parsePreviewToEditorMessage({ ...ready, capabilities })).toEqual(
        ready,
      );
    }
  });
});

describe("the document a frame→editor message comes from (C5, A1)", () => {
  const SESSION = "11111111-1111-4111-8111-111111111111";
  const ORIGIN = "https://preview.example.net";
  const ID = /^[0-9a-f]{32}$/;

  function framePosting() {
    const postMessage = vi.fn();
    const parent = Object.getOwnPropertyDescriptor(window, "parent");
    Object.defineProperty(window, "parent", {
      value: { postMessage },
      configurable: true,
    });
    return {
      postMessage,
      restore: () => {
        if (parent) Object.defineProperty(window, "parent", parent);
      },
    };
  }

  it("mints one bounded id per module instance, from getRandomValues", async () => {
    const id = documentPreviewIdentity();
    expect(id).toMatch(ID);
    expect(documentPreviewIdentity()).toBe(id);
    // A plain-HTTP LAN preview is not a secure context: randomUUID may be
    // missing there, so the id never depends on it.
    const randomUUID = vi
      .spyOn(crypto, "randomUUID")
      .mockImplementation(() => {
        throw new Error("not a secure context");
      });
    vi.resetModules();
    const other = await import("./preview-protocol");
    const next = other.documentPreviewIdentity();
    expect(next).toMatch(ID);
    expect(next).not.toBe(id);
    expect(other.documentPreviewIdentity()).toBe(next);
    expect(randomUUID).not.toHaveBeenCalled();
  });

  it("stamps it on every frame→editor envelope, beside the session, over anything the message says", () => {
    const frame = framePosting();
    try {
      postPreviewToEditorMessage(
        {
          type: "morph:storefront-preview-pong",
          heartbeatId: 3,
          // A message cannot name its own document.
          previewDocument: "f".repeat(32),
        } as never,
        { targetOrigin: ORIGIN, previewSession: SESSION },
      );
      expect(frame.postMessage).toHaveBeenCalledWith(
        {
          type: "morph:storefront-preview-pong",
          heartbeatId: 3,
          previewSession: SESSION,
          previewDocument: documentPreviewIdentity(),
        },
        ORIGIN,
      );
    } finally {
      frame.restore();
    }
  });

  describe("read once, at the envelope", () => {
    const source = {} as Window;
    const security = {
      expectedOrigin: ORIGIN,
      expectedSource: source,
      previewSession: SESSION,
    };
    const eventWith = (extra: Record<string, unknown>) =>
      ({
        origin: ORIGIN,
        source,
        data: {
          type: "morph:storefront-preview-pong",
          heartbeatId: 1,
          previewSession: SESSION,
          ...extra,
        },
      }) as MessageEvent<unknown>;
    const pong = { type: "morph:storefront-preview-pong", heartbeatId: 1 };

    it("returns a present id beside the message, which stays as it was", () => {
      const id = "0123456789abcdef0123456789abcdef";
      expect(
        parsePreviewToEditorEnvelope(eventWith({ previewDocument: id }), security),
      ).toEqual({ message: pong, previewDocument: id, malformedDocument: false });
      // The message parser itself never carries it.
      expect(
        parsePreviewToEditorEvent(eventWith({ previewDocument: id }), security),
      ).toEqual(pong);
    });

    it("reads an absent id as null: unverified, never a match", () => {
      expect(parsePreviewToEditorEnvelope(eventWith({}), security)).toEqual({
        message: pong,
        previewDocument: null,
        malformedDocument: false,
      });
    });

    it("reads a malformed id as absent, and says it was malformed", () => {
      for (const previewDocument of [
        "0123456789ABCDEF0123456789ABCDEF",
        "0123456789abcdef0123456789abcde",
        "0123456789abcdef0123456789abcdef0",
        "0123456789abcdef-123456789abcdef",
        42,
        null,
        { id: "0123456789abcdef0123456789abcdef" },
      ]) {
        expect(
          parsePreviewToEditorEnvelope(eventWith({ previewDocument }), security),
        ).toEqual({ message: pong, previewDocument: null, malformedDocument: true });
      }
    });

    it("keeps every envelope check: origin, source, session, schema", () => {
      const id = "0123456789abcdef0123456789abcdef";
      const event = eventWith({ previewDocument: id });
      expect(
        parsePreviewToEditorEnvelope(event, {
          ...security,
          expectedOrigin: "https://attacker.example",
        }),
      ).toBeNull();
      expect(
        parsePreviewToEditorEnvelope(event, {
          ...security,
          expectedSource: {} as Window,
        }),
      ).toBeNull();
      expect(
        parsePreviewToEditorEnvelope(event, {
          ...security,
          previewSession: "22222222-2222-4222-8222-222222222222",
        }),
      ).toBeNull();
      expect(
        parsePreviewToEditorEnvelope(
          eventWith({ previewDocument: id, heartbeatId: -1 }),
          security,
        ),
      ).toBeNull();
    });
  });
});

describe("the editor capability announcement", () => {
  const message = (previewDocument: unknown) => ({
    type: "morph:storefront-preview-editor-capabilities",
    capabilities: ["code-default-selection"],
    previewDocument,
  });
  const current = "a".repeat(32);

  it("applies only to the document it names", () => {
    const parsed = parseEditorToPreviewMessage(message(current));
    expect(parsed).not.toBeNull();
    expect(acceptedEditorCapabilities(parsed, current)).toEqual([
      "code-default-selection",
    ]);
  });

  it("ignores an announcement for an older document", () => {
    const parsed = parseEditorToPreviewMessage(message("b".repeat(32)));
    expect(parsed).not.toBeNull();
    expect(acceptedEditorCapabilities(parsed, current)).toEqual([]);
  });

  it("rejects a missing or malformed document id", () => {
    expect(parseEditorToPreviewMessage(message(undefined))).toBeNull();
    expect(parseEditorToPreviewMessage(message("not-a-document-id"))).toBeNull();
    expect(acceptedEditorCapabilities(null, current)).toEqual([]);
  });
});

describe("frame-follow navigation epoch protocol fields", () => {
  it("parses frameNavigationEpoch, navigationIntent, followEpoch, and route-applied status", () => {
    expect(
      parsePreviewToEditorMessage({
        type: "morph:storefront-preview-structure",
        nodes: [],
        routePath: "/detail",
        frameNavigationEpoch: 3,
      }),
    ).toEqual({
      type: "morph:storefront-preview-structure",
      nodes: [],
      routePath: "/detail",
      frameNavigationEpoch: 3,
    });
    expect(
      parsePreviewToEditorMessage({
        type: "morph:storefront-preview-structure",
        nodes: [],
        routePath: "/detail",
        frameNavigationEpoch: -1,
      }),
    ).toBeNull();

    expect(
      parseEditorToPreviewMessage({
        type: "morph:storefront-preview-set-route",
        templateId: "tpl-1",
        routePath: "/detail",
        routeRequestId: 2,
        navigationIntent: "frame-follow",
        followEpoch: 3,
      }),
    ).toEqual({
      type: "morph:storefront-preview-set-route",
      templateId: "tpl-1",
      routePath: "/detail",
      routeRequestId: 2,
      navigationIntent: "frame-follow",
      followEpoch: 3,
    });
    expect(
      parseEditorToPreviewMessage({
        type: "morph:storefront-preview-set-route",
        templateId: "tpl-1",
        routePath: "/detail",
        navigationIntent: "unknown",
      }),
    ).toBeNull();

    expect(
      parsePreviewToEditorMessage({
        type: "morph:storefront-preview-route-applied",
        routeRequestId: 2,
        routePath: "/home",
        status: "superseded",
      }),
    ).toEqual({
      type: "morph:storefront-preview-route-applied",
      routeRequestId: 2,
      routePath: "/home",
      status: "superseded",
    });
    expect(
      parsePreviewToEditorMessage({
        type: "morph:storefront-preview-route-applied",
        routeRequestId: 2,
        routePath: "/home",
        status: "invalid",
      }),
    ).toBeNull();
  });
});

describe("a ready's document start", () => {
  const ready = { type: "morph:storefront-preview-ready" } as const;

  it("is kept when it is a positive finite time", () => {
    expect(
      parsePreviewToEditorMessage({ ...ready, documentStartedAt: 1_796_800_000_123.4 }),
    ).toEqual({ ...ready, documentStartedAt: 1_796_800_000_123.4 });
  });

  it.each([
    ["a string", "1796800000123"],
    ["not a number", Number.NaN],
    ["infinite", Number.POSITIVE_INFINITY],
    ["zero", 0],
    ["negative", -5],
    ["null", null],
  ])("is dropped, and the ready still taken, when it is %s", (_label, documentStartedAt) => {
    expect(parsePreviewToEditorMessage({ ...ready, documentStartedAt })).toEqual(
      ready,
    );
  });
});

describe("trusted user activity inside the preview", () => {
  it("accepts morph:storefront-preview-user-activity", () => {
    expect(
      parsePreviewToEditorMessage({
        type: "morph:storefront-preview-user-activity",
      }),
    ).toEqual({
      type: "morph:storefront-preview-user-activity",
    });
  });

  it("requires exact origin, source, and preview session on the window event", () => {
    const source = {} as Window;
    const session = "11111111-1111-4111-8111-111111111111";
    const event = {
      origin: "https://preview.example.net",
      source,
      data: {
        type: "morph:storefront-preview-user-activity",
        previewSession: session,
      },
    } as MessageEvent<unknown>;
    expect(
      parsePreviewToEditorEvent(event, {
        expectedOrigin: "https://preview.example.net",
        expectedSource: source,
        previewSession: session,
      }),
    ).toEqual({ type: "morph:storefront-preview-user-activity" });
    expect(
      parsePreviewToEditorEvent(event, {
        expectedOrigin: "https://attacker.example",
        expectedSource: source,
        previewSession: session,
      }),
    ).toBeNull();
  });
});
