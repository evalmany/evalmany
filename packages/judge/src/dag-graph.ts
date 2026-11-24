import type { Scorer } from '@trialkit/core';
import { rejectUnknownKeys } from '@trialkit/core/internal';
import { describeValue, isPlainObject, trimText } from '@trialkit/core/util';
import { checkWellFormed } from './options.js';
import { checkLabel } from './template.js';

/** A model task whose text is available to later nodes on the selected path. */
export interface DagTaskNode {
  id: string;
  kind: 'task';
  question: string;
  next: string;
}

/** A binary question, or a question with a closed, ordered set of labels. */
export interface DagJudgmentNode {
  id: string;
  kind: 'judgment';
  question: string;
  /** Omit for a boolean verdict and edges named `true` and `false`. */
  labels?: readonly string[] | undefined;
  edges: Readonly<Record<string, string>>;
}

/** A terminal score, or another scorer applied to the original case and output. */
export type DagVerdictNode<I = unknown, O = unknown, E = unknown> = {
  id: string;
  kind: 'verdict';
} & ({ score: number; scorer?: never } | { scorer: Scorer<I, O, E>; score?: never });

/** One node of a decision graph. Graphs have at most 128 nodes and a depth of 32 nodes. */
export type DagNode<I = unknown, O = unknown, E = unknown> =
  | DagTaskNode
  | DagJudgmentNode
  | DagVerdictNode<I, O, E>;

export interface CheckedGraph<I, O, E> {
  nodes: ReadonlyMap<string, DagNode<I, O, E>>;
  root: string;
  description: readonly unknown[];
}

export function graphText(option: string, value: unknown): asserts value is string {
  if (typeof value !== 'string' || trimText(value) === '') {
    throw new TypeError(
      `dagJudge: ${option} must be a nonblank string, got ${describeValue(value)}`,
    );
  }
  checkWellFormed(`dagJudge: ${option}`, value);
}

export function unitOption(option: string, value: unknown): asserts value is number {
  if (typeof value !== 'number' || !(value >= 0 && value <= 1)) {
    throw new RangeError(`dagJudge: ${option} must be from 0 to 1, got ${describeValue(value)}`);
  }
}

function judgment(node: DagJudgmentNode): DagJudgmentNode {
  const { labels, edges } = node;
  if (labels !== undefined) {
    if (!Array.isArray(labels) || labels.length < 2 || new Set(labels).size !== labels.length) {
      throw new TypeError(
        `dagJudge: labels must contain at least two distinct strings, got ${describeValue(labels)}`,
      );
    }
    for (const label of labels) {
      graphText('labels item', label);
      checkLabel('dagJudge: labels', label);
    }
  }
  const answers = labels ?? ['true', 'false'];
  if (
    !isPlainObject(edges) ||
    Object.keys(edges).length !== answers.length ||
    answers.some((label) => !Object.hasOwn(edges, label))
  ) {
    throw new TypeError(
      `dagJudge: edges must map every answer exactly once, got ${describeValue(edges)}`,
    );
  }
  for (const target of Object.values(edges)) graphText('edge target', target);
  return {
    id: node.id,
    kind: 'judgment',
    question: node.question,
    ...(labels !== undefined && { labels: [...labels] }),
    edges: { ...edges },
  };
}

function snapshot<I, O, E>(node: DagNode<I, O, E>): DagNode<I, O, E> {
  if (!isPlainObject(node as unknown))
    throw new TypeError(`dagJudge: node must be an object, got ${describeValue(node)}`);
  const keys = {
    task: ['id', 'kind', 'question', 'next'],
    judgment: ['id', 'kind', 'question', 'labels', 'edges'],
    verdict: ['id', 'kind', 'score', 'scorer'],
  };
  if (!Object.hasOwn(keys, node.kind))
    throw new TypeError(
      `dagJudge: kind must be task, judgment or verdict, got ${describeValue(node.kind)}`,
    );
  rejectUnknownKeys('dagJudge: node', node as object, keys[node.kind]);
  graphText('node.id', node.id);
  if (node.kind !== 'verdict') graphText('node.question', node.question);
  if (node.kind === 'task') {
    graphText('node.next', node.next);
    return { id: node.id, kind: 'task', question: node.question, next: node.next };
  }
  if (node.kind === 'judgment') return judgment(node);
  if ((node.score !== undefined) === (node.scorer !== undefined))
    throw new TypeError('dagJudge: verdict needs exactly one of score or scorer');
  if (node.scorer === undefined) {
    unitOption('node.score', node.score);
    return { id: node.id, kind: 'verdict', score: node.score };
  }
  const delegate = node.scorer;
  graphText('scorer.name', delegate?.name);
  graphText('scorer.version', delegate?.version);
  if (typeof delegate?.score !== 'function')
    throw new TypeError(
      `dagJudge: scorer.score must be a function, got ${describeValue(delegate)}`,
    );
  return {
    id: node.id,
    kind: 'verdict',
    scorer: {
      name: delegate.name,
      version: delegate.version,
      score: delegate.score.bind(delegate),
    },
  };
}

function children<I, O, E>(node: DagNode<I, O, E>): readonly string[] {
  if (node.kind === 'task') return [node.next];
  return node.kind === 'judgment' ? Object.values(node.edges) : [];
}

function rootOf<I, O, E>(nodes: ReadonlyMap<string, DagNode<I, O, E>>) {
  const indegree = new Map(Array.from(nodes.keys(), (id) => [id, 0]));
  for (const node of nodes.values()) {
    for (const id of children(node)) {
      if (!nodes.has(id))
        throw new TypeError(`dagJudge: edge targets unknown node ${describeValue(id)}`);
      indegree.set(id, (indegree.get(id) as number) + 1);
    }
  }
  const roots = Array.from(nodes.keys()).filter((id) => indegree.get(id) === 0);
  if (roots.length !== 1)
    throw new TypeError(`dagJudge: graph needs one root, got ${roots.length}`);
  return { root: roots[0] as string, indegree };
}

function checkPaths<I, O, E>(
  nodes: ReadonlyMap<string, DagNode<I, O, E>>,
  root: string,
  indegree: Map<string, number>,
): void {
  const pending = [root];
  const depths = new Map([[root, 1]]);
  for (const id of pending) {
    const depth = depths.get(id) as number;
    if (depth > 32) throw new TypeError(`dagJudge: graph depth must be at most 32, got ${depth}`);
    for (const child of children(nodes.get(id) as DagNode<I, O, E>)) {
      depths.set(child, Math.max(depths.get(child) ?? 0, depth + 1));
      const degree = (indegree.get(child) as number) - 1;
      indegree.set(child, degree);
      if (degree === 0) pending.push(child);
    }
  }
  if (pending.length !== nodes.size)
    throw new TypeError('dagJudge: graph must be acyclic and every node reachable');
}

/** Validates all branches without recursion, then snapshots the execution and hashing data. */
export function checkGraph<I, O, E>(graph: readonly DagNode<I, O, E>[]): CheckedGraph<I, O, E> {
  if (!Array.isArray(graph) || graph.length === 0 || graph.length > 128)
    throw new TypeError(`dagJudge: graph must contain 1 to 128 nodes, got ${describeValue(graph)}`);
  const nodes = new Map<string, DagNode<I, O, E>>();
  for (const raw of graph) {
    const node = snapshot(raw);
    if (nodes.has(node.id))
      throw new TypeError(`dagJudge: duplicate node.id ${describeValue(node.id)}`);
    nodes.set(node.id, node);
  }
  const { root, indegree } = rootOf(nodes);
  checkPaths(nodes, root, indegree);
  const description = Array.from(nodes.values())
    .sort((a, b) => {
      if (a.id === b.id) return 0;
      return a.id < b.id ? -1 : 1;
    })
    .map((node) =>
      node.kind === 'verdict' && node.scorer !== undefined
        ? {
            id: node.id,
            kind: node.kind,
            scorer: { name: node.scorer.name, version: node.scorer.version },
          }
        : node,
    );
  return { nodes, root, description };
}
