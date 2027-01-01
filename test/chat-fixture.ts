// Exercise Pi's actual Responses adapter without contacting a model or using credentials.
export function fixture(answer: string | { title: string } | { tool: string; args: object }, status: 'completed' | 'incomplete' = 'completed',
  usage: object | null = { input_tokens: 101, output_tokens: 17, total_tokens: 118 }): Response {
  const id = crypto.randomUUID();
  const item = typeof answer === 'string'
    ? { type: 'message', id, role: 'assistant', content: [{ type: 'output_text', text: answer }] }
    : { type: 'function_call', id, call_id: crypto.randomUUID(), name: 'tool' in answer ? answer.tool : 'workspace_create_task',
      arguments: JSON.stringify('tool' in answer ? answer.args : answer) };
  const events = [
    { type: 'response.created', response: { id: crypto.randomUUID() } },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: `response.${status}`, response: {
      status, output: [item], usage: usage ?? undefined,
      incomplete_details: status === 'incomplete' ? { reason: 'max_output_tokens' } : null,
    } },
  ];
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}
