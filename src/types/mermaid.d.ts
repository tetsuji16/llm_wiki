declare module "mermaid" {
  interface MermaidRenderResult {
    svg: string
    bindFunctions?: (element: Element) => void
  }

  interface MermaidApi {
    initialize(config: Record<string, unknown>): void
    setParseErrorHandler(handler: (error: unknown) => void): void
    render(
      id: string,
      text: string,
      container?: Element,
    ): Promise<MermaidRenderResult>
  }

  const mermaid: MermaidApi
  export default mermaid
}
