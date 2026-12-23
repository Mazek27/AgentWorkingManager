// Types of quote.mjs for the hooks module (`tsc -p plugin`).
export const safeId: (id: string | null | undefined) => string;
export const quoteBlock: (text: string) => string;
