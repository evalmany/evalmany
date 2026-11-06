// The model boundary of the service. The default model is a deterministic fake: it never reads the
// network, and the same note always gets the same JSON. The black-box eval does not import this
// file. It calls the HTTP service.
import { type Route, routeNote } from './route.ts';

export interface NoteModel {
  /** The route as JSON text. Rejects when `signal` is already aborted. */
  complete(note: string, signal: AbortSignal): Promise<string>;
}

/** A stand-in for a model. The reply is `JSON.stringify` of {@link routeNote}. */
export function fakeModel(): NoteModel {
  return {
    async complete(note, signal) {
      if (signal.aborted) throw new Error('the model call was aborted');
      return JSON.stringify(routeNote(note));
    },
  };
}

/** The route in a model reply. Throws when the text is not a route. */
export function readModelRoute(text: string): Route {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('the model reply is not JSON');
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const queue = 'queue' in value ? value.queue : undefined;
    const urgency = 'urgency' in value ? value.urgency : undefined;
    const title = 'title' in value ? value.title : undefined;
    if (
      (queue === 'billing' || queue === 'bug' || queue === 'account' || queue === 'other') &&
      (urgency === 1 || urgency === 2 || urgency === 3) &&
      typeof title === 'string'
    ) {
      return { queue, urgency, title };
    }
  }
  throw new Error('the model reply is not a route');
}
