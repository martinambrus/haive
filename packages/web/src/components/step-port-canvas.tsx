'use client';

import { useMemo, useState } from 'react';
import {
  ReactFlow,
  MarkerType,
  Handle,
  Position,
  Controls,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { StepPort, StepPortGraph } from '@haive/shared/step-ports';
import { InlineMarkdown } from '@/components/markdown/inline-markdown';

const ROW_HEIGHT = 300;
type GraphNode = Node<
  { node: StepPortGraph['nodes'][number]; connectable: boolean; select: (port: string) => void },
  'ports'
>;

function Port({
  port,
  input,
  select,
  connectable,
}: {
  port: StepPort & { state?: string };
  input: boolean;
  connectable: boolean;
  select: () => void;
}) {
  const color =
    port.state === 'dangling'
      ? 'text-red-300 border-red-400'
      : port.state === 'ambiguous'
        ? 'text-amber-300 border-amber-400'
        : 'text-neutral-200 border-neutral-700';
  return (
    <button
      type="button"
      className={`nodrag nopan relative block w-full rounded border p-2 text-left text-xs ${color}`}
      onClick={select}
      aria-label={`${input ? 'Input' : 'Output'} ${port.id}${port.state ? `: ${port.state}` : ''}`}
    >
      <Handle
        id={port.id}
        type={input ? 'target' : 'source'}
        position={input ? Position.Left : Position.Right}
        isConnectable={connectable}
      />
      <span className="block font-medium">{port.adapter ?? port.role}</span>
      <span className="block font-mono text-indigo-300">
        {port.contract.id}@{port.contract.version}
      </span>
      {port.alternatives && (
        <span className="block">
          {port.alternatives.map((p) => `${p.role}@${p.contract.version}`).join(' → ')}
        </span>
      )}
      <span className="block">
        {port.authorship} · {port.optional ? 'optional' : 'required'}
        {port.state ? ` · ${port.state}` : ''}
      </span>
    </button>
  );
}
function PortsNode({ data }: NodeProps<GraphNode>) {
  const { node, select, connectable } = data;
  return (
    <div className="w-[600px] rounded-lg border border-neutral-600 bg-neutral-950 p-3 text-neutral-100">
      <p className="mb-2 font-medium">{node.label}</p>
      <div className="grid grid-cols-2 gap-4">
        <div className="flex flex-col gap-2">
          {node.inputs.map((port) => (
            <Port
              connectable={connectable}
              key={port.id}
              port={port}
              input
              select={() => select(port.id)}
            />
          ))}
        </div>
        <div className="flex flex-col gap-2">
          {node.outputs.map((port) => (
            <Port
              connectable={connectable}
              key={port.id}
              port={port}
              input={false}
              select={() => select(port.id)}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
const nodeTypes = { ports: PortsNode };
export default function StepPortCanvas({
  graph,
  onReorder,
  compact = false,
  onBind,
}: {
  graph: StepPortGraph;
  onBind?: (consumer: string, input: string, producer: string) => void;
  onReorder?: (from: number, to: number) => void;
  compact?: boolean;
}) {
  const [selected, setSelected] = useState<{ index: number; port: string } | null>(null);
  const layout: GraphNode[] = useMemo(
    () =>
      graph.nodes.map((node, index) => ({
        id: `${index}:${node.id}`,
        type: 'ports',
        position: { x: 0, y: index * ROW_HEIGHT },
        data: { node, connectable: !!onBind, select: (port) => setSelected({ index, port }) },
      })),
    [graph, onBind],
  );
  const [transient, setTransient] = useState<{ graph: StepPortGraph; nodes: GraphNode[] } | null>(
    null,
  );
  const nodes = transient?.graph === graph ? transient.nodes : layout;
  const edges = graph.edges.map((edge, index) => {
    const highlighted =
      selected &&
      ((selected.index === edge.sourceIndex && selected.port === edge.sourcePort) ||
        (selected.index === edge.targetIndex && selected.port === edge.targetPort));
    return {
      id: String(index),
      source: `${edge.sourceIndex}:${edge.source}`,
      target: `${edge.targetIndex}:${edge.target}`,
      markerEnd: { type: MarkerType.ArrowClosed },
      sourceHandle: edge.sourcePort,
      targetHandle: edge.targetPort,
      style: { stroke: highlighted ? '#a5b4fc' : '#a3a3a3', strokeWidth: highlighted ? 3 : 1.5 },
    };
  });
  return (
    <div>
      <InlineMarkdown
        className="mb-2 text-xs text-neutral-400"
        body={`${onReorder ? 'Drag a step vertically to change its order. ' : 'Read-only step order. '}Select a port to highlight its edges. Use List for keyboard access.`}
      />
      <div
        className={`${compact ? 'h-[320px]' : 'h-[650px]'} rounded border border-neutral-700`}
        aria-label="Step port canvas"
      >
        <ReactFlow
          nodes={nodes}
          onNodesChange={(changes) =>
            setTransient((current) => ({
              graph,
              nodes: changes.applyTo(current?.graph === graph ? current.nodes : layout),
            }))
          }
          edges={edges}
          nodeTypes={nodeTypes}
          forceColorMode="dark"
          nodesDraggable={onReorder !== undefined}
          nodesConnectable={!!onBind}
          onConnect={(connection) => {
            const sourceIndex = Number(connection.source?.split(':')[0]),
              targetIndex = Number(connection.target?.split(':')[0]);
            const source = graph.nodes[sourceIndex],
              target = graph.nodes[targetIndex];
            const input = target?.inputs.find((p) => p.id === connection.targetHandle);
            const output = source?.outputs.find((p) => p.id === connection.sourceHandle);
            if (
              source &&
              target &&
              input &&
              output &&
              sourceIndex < targetIndex &&
              input.role === output.role &&
              input.contract.id === output.contract.id &&
              input.contract.version === output.contract.version
            )
              onBind?.(target.id, input.id, source.id);
          }}
          edgesReconnectable={false}
          elevateEdgesOnSelect={false}
          deleteKeyCode={null}
          fitView
          fitViewOptions={{ maxZoom: 1, nodes: nodes.slice(0, 2), padding: '4.545454545%' }}
          minZoom={0.05}
          onNodeDragStop={(_, node) => {
            const from = nodes.findIndex((item) => item.id === node.id);
            const to = Math.max(
              0,
              Math.min(nodes.length - 1, Math.round(node.position.y / ROW_HEIGHT)),
            );
            if (from !== to) onReorder?.(from, to);
            // Discard transient positions even after a refused move. Order always comes from the draft.
            setTransient({
              graph,
              nodes: layout.map((node) => ({ ...node, position: { ...node.position } })),
            });
          }}
        >
          <Controls showInteractive={false} />
        </ReactFlow>
      </div>
    </div>
  );
}
