// Fictional tools: these do not access an order system or move money.
const orderInput = {
  type: 'object' as const,
  properties: { orderId: { type: 'string', minLength: 1, description: 'The order identifier.' } },
  required: ['orderId'],
  additionalProperties: false,
};

export const tools = [
  { name: 'lookupOrder', description: 'Find the status of an order.', inputSchema: orderInput },
  { name: 'refundOrder', description: 'Refund an order.', inputSchema: orderInput },
  {
    name: 'escalate',
    description: 'Ask support to investigate an order.',
    inputSchema: orderInput,
  },
];

export function toolArguments(args: unknown): { orderId: string } {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new Error('Tool arguments must be an object.');
  }
  const { orderId } = args as Record<string, unknown>;
  if (typeof orderId !== 'string' || orderId === '' || Object.keys(args).length !== 1) {
    throw new Error('Tool arguments must contain only a nonempty orderId.');
  }
  return { orderId };
}

export function executeTool(
  name: string,
  { orderId }: { orderId: string },
): Record<string, string | boolean> {
  switch (name) {
    case 'lookupOrder':
      return { orderId, status: 'delayed' };
    case 'refundOrder':
      return { orderId, refunded: true };
    case 'escalate':
      return { orderId, ticket: `support-${orderId}` };
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
