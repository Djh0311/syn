import { type CSSProperties, type ReactNode, useMemo, useState } from "react";
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type KeyboardCoordinateGetter,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  rectSortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { cn } from "./primitives";

const SPRING_TRANSITION = "transform 220ms cubic-bezier(0.22, 1, 0.36, 1)";

/**
 * Pure reorder helper by item ID.
 * Correctly moves items to any position including index 0 and the very last index.
 */
export function reorderById<T extends string>(ids: readonly T[], activeId: T, overId: T): T[] {
  if (activeId === overId) return [...ids];
  const fromIndex = ids.indexOf(activeId);
  const toIndex = ids.indexOf(overId);
  if (fromIndex < 0 || toIndex < 0) return [...ids];
  const next = [...ids];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

type GridCell = { left: number; top: number; width: number; height: number };

export function adjacentGridCell(from: GridCell, cells: GridCell[], key: string) {
  const horizontal = key === "ArrowLeft" || key === "ArrowRight";
  const direction = key === "ArrowLeft" || key === "ArrowUp" ? -1 : 1;
  const centerX = (r: GridCell) => r.left + r.width / 2;
  const sameRow = (a: GridCell, b: GridCell) =>
    Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top) > Math.min(a.height, b.height) / 2;
  if (horizontal) {
    return cells.filter(r => sameRow(from, r) && direction * (r.left - from.left) > 1)
      .sort((a, b) => direction * (a.left - b.left))[0];
  }
  const rows = cells.filter(r => !sameRow(from, r) && direction * (r.top - from.top) > 0);
  const nearest = rows.sort((a, b) => direction * (a.top - b.top))[0];
  return nearest && rows.filter(r => sameRow(nearest, r))
    .sort((a, b) => Math.abs(centerX(a) - centerX(from)) - Math.abs(centerX(b) - centerX(from)))[0];
}

// The floating preview is scaled. Use the original grid cell as the origin for every key.
const gridKeyboardCoordinates: KeyboardCoordinateGetter = (event, { context }) => {
  if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.code)) return;
  event.preventDefault();
  const { active, over, collisionRect, droppableRects, droppableContainers } = context;
  if (!active || !collisionRect) return;
  const from = droppableRects.get(over?.id ?? active.id);
  if (!from) return;
  const cells = droppableContainers.getEnabled().flatMap((entry) => {
    if (entry.node.current?.dataset.sortableLocked === "true") return [];
    const cell = droppableRects.get(entry.id);
    return cell ? [cell] : [];
  });
  const next = adjacentGridCell(from, cells, event.code);
  if (!next) return;
  return {
    x: next.left + (next.width - collisionRect.width) / 2,
    y: next.top + (next.height - collisionRect.height) / 2,
  };
};

export interface AppleSortableItemProps {
  id: string;
  disabled?: boolean;
  locked?: boolean;
}

export interface AppleSortableRenderCtx {
  id: string;
  index: number;
  isDragging: boolean;
  locked: boolean;
  handleProps: Record<string, unknown>;
  setActivatorNodeRef: (el: HTMLElement | null) => void;
}

/** Thin wrapper around `@dnd-kit/sortable` `useSortable` with Apple spring displacement defaults. */
export function useSortableItem({ id, disabled = false, locked = false }: AppleSortableItemProps) {
  const isDisabled = disabled || locked;
  const sortable = useSortable({ id, disabled: isDisabled });
  const transform = CSS.Transform.toString(sortable.transform);
  const style: CSSProperties = {
    transform: transform ?? undefined,
    transition: sortable.transition ?? SPRING_TRANSITION,
  };
  const handleProps: Record<string, unknown> = isDisabled
    ? {}
    : { ...sortable.attributes, ...sortable.listeners };

  return {
    ...sortable,
    isDisabled,
    style,
    handleProps,
  };
}

export interface AppleSortableProps<T> {
  items: readonly T[];
  getId: (item: T) => string;
  onReorder: (nextIds: string[], activeId: string, overId: string) => void;
  layout?: "list" | "grid" | "horizontal";
  disabled?: boolean;
  isItemLocked?: (id: string) => boolean;
  renderItem: (item: T, ctx: AppleSortableRenderCtx) => ReactNode;
  renderOverlay?: (item: T) => ReactNode;
  className?: string;
  itemClassName?: string;
  dragHandleOnly?: boolean;
  activationDistance?: number;
}

function SortableRow<T>({
  item,
  id,
  index,
  disabled,
  locked,
  dragHandleOnly,
  itemClassName,
  renderItem,
}: {
  item: T;
  id: string;
  index: number;
  disabled: boolean;
  locked: boolean;
  dragHandleOnly: boolean;
  itemClassName?: string;
  renderItem: (item: T, ctx: AppleSortableRenderCtx) => ReactNode;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    isDragging,
    isDisabled,
    style,
    handleProps,
  } = useSortableItem({ id, disabled, locked });

  const containerBinding = !dragHandleOnly && !isDisabled ? { ...attributes, ...listeners } : {};
  const ctxHandleProps = dragHandleOnly && !isDisabled ? handleProps : {};

  return (
    <div
      ref={setNodeRef}
      style={style}
      data-sortable-id={id}
      data-sortable-locked={locked ? "true" : undefined}
      data-dragging={isDragging ? "true" : undefined}
      className={cn(
        "syn-sortable-item",
        isDragging && "opacity-40",
        !dragHandleOnly && !isDisabled && "cursor-grab active:cursor-grabbing",
        itemClassName,
      )}
      {...containerBinding}
    >
      {renderItem(item, {
        id,
        index,
        isDragging,
        locked,
        handleProps: ctxHandleProps,
        setActivatorNodeRef,
      })}
    </div>
  );
}

/**
 * Apple-grade sortable container powered by `@dnd-kit/core` + `@dnd-kit/sortable`.
 * Supports vertical list and 2D grid sorting, locked items, drag handles, keyboard fallback,
 * floating `DragOverlay` with micro-shadow + `scale(1.02)`, and `prefers-reduced-motion`.
 */
export function AppleSortable<T>({
  items,
  getId,
  onReorder,
  layout = "list",
  disabled = false,
  isItemLocked,
  renderItem,
  renderOverlay,
  className,
  itemClassName,
  dragHandleOnly = false,
  activationDistance = 5,
}: AppleSortableProps<T>) {
  const [activeId, setActiveId] = useState<string | null>(null);
  const is2D = layout === "grid" || layout === "horizontal";
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: activationDistance } }),
    useSensor(KeyboardSensor, { coordinateGetter: is2D ? gridKeyboardCoordinates : sortableKeyboardCoordinates }),
  );

  const ids = useMemo(() => items.map(getId), [items, getId]);
  const strategy = is2D ? rectSortingStrategy : verticalListSortingStrategy;
  const activeIndex = activeId !== null ? ids.indexOf(activeId) : -1;
  const activeItem = activeIndex >= 0 ? items[activeIndex] : undefined;

  const handleDragStart = (event: DragStartEvent) => {
    const id = String(event.active.id);
    if (disabled || isItemLocked?.(id)) return;
    setActiveId(id);
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    setActiveId(null);
    if (disabled || !over) return;
    const fromId = String(active.id);
    const toId = String(over.id);
    if (fromId === toId) return;
    if (isItemLocked?.(fromId) || isItemLocked?.(toId)) return;
    const nextIds = reorderById(ids, fromId, toId);
    onReorder(nextIds, fromId, toId);
  };

  const handleDragCancel = () => {
    setActiveId(null);
  };

  const noopRef = () => {};

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onDragCancel={handleDragCancel}
    >
      <SortableContext items={ids} strategy={strategy}>
        <div
          data-sortable-layout={layout}
          className={cn(
            layout === "grid"
              ? "grid gap-3"
              : layout === "horizontal"
                ? "flex flex-wrap items-center gap-1.5"
                : "flex flex-col",
            className,
          )}
        >
          {items.map((item, index) => {
            const id = ids[index];
            const locked = Boolean(isItemLocked?.(id));
            return (
              <SortableRow
                key={id}
                item={item}
                id={id}
                index={index}
                disabled={disabled}
                locked={locked}
                dragHandleOnly={dragHandleOnly}
                itemClassName={itemClassName}
                renderItem={renderItem}
              />
            );
          })}
        </div>
      </SortableContext>
      <DragOverlay>
        {activeItem !== undefined ? (
          <div className={cn("syn-sortable-overlay rounded-xl", itemClassName)}>
            {renderOverlay
              ? renderOverlay(activeItem)
              : renderItem(activeItem, {
                  id: activeId!,
                  index: activeIndex,
                  isDragging: true,
                  locked: false,
                  handleProps: {},
                  setActivatorNodeRef: noopRef,
                })}
          </div>
        ) : null}
      </DragOverlay>
    </DndContext>
  );
}

/** Convenience wrapper for vertical sortable lists. */
export function AppleSortableList<T>(props: Omit<AppleSortableProps<T>, "layout">) {
  return <AppleSortable {...props} layout="list" />;
}

/** Convenience wrapper for 2D sortable grids. */
export function AppleSortableGrid<T>(props: Omit<AppleSortableProps<T>, "layout">) {
  return <AppleSortable {...props} layout="grid" />;
}
