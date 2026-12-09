import { useState } from "react";

export type StrategySelectionRequest =
  | { ids: string[] }
  | { all: true; strategyId: string; excludeIds: string[] };

export interface HistoryEditState {
  editing: boolean;
  all: boolean;
  ids: ReadonlySet<string>;
}
const EMPTY: HistoryEditState = { editing: false, all: false, ids: new Set() };

/** 전략 그룹의 전체 선택·제외 상태를 현재 페이지 항목과 서버 집계에 맞춰 요약한다. */
export function resolveHistoryGroupSelection(
  groupId: string,
  state: HistoryEditState,
  pageDeletableIds: readonly string[],
  deletableTotal: number,
  selectionCount: number,
) {
  const selectedIds = state.all ? [] : pageDeletableIds.filter((id) => state.ids.has(id));
  const count = state.all ? selectionCount : selectedIds.length;
  const checked =
    deletableTotal > 0 && count === deletableTotal
      ? true
      : count > 0
        ? ("indeterminate" as const)
        : false;
  return {
    editing: state.editing,
    all: state.all,
    count,
    checked,
    isSelected: (id: string) => state.all !== state.ids.has(id),
    request: (): StrategySelectionRequest =>
      state.all
        ? { all: true, strategyId: groupId, excludeIds: [...state.ids] }
        : { ids: selectedIds },
  };
}

/** 다른 전략의 편집·페이지 전환·삭제가 현재 전략의 선택을 지우지 않게 한다. */
export function useHistoryEditing() {
  const [groups, setGroups] = useState<Record<string, HistoryEditState>>({});
  const update = (id: string, change: (state: HistoryEditState) => HistoryEditState) =>
    setGroups((previous) => ({ ...previous, [id]: change(previous[id] ?? EMPTY) }));
  return {
    state: (id: string) => groups[id] ?? EMPTY,
    excludeIds: (id: string) => {
      const state = groups[id] ?? EMPTY;
      return state.all ? [...state.ids] : [];
    },
    forGroup: (
      groupId: string,
      pageDeletableIds: readonly string[],
      deletableTotal: number,
      selectionCount: number,
    ) => resolveHistoryGroupSelection(groupId, groups[groupId] ?? EMPTY, pageDeletableIds, deletableTotal, selectionCount),
    setEditing: (id: string, editing: boolean) => update(id, () => ({ editing, all: false, ids: new Set() })),
    clear: (id?: string) => {
      if (id !== undefined) update(id, (state) => ({ ...state, all: false, ids: new Set() }));
      else setGroups((previous) => Object.fromEntries(Object.entries(previous).map(([key, state]) => [key, { ...state, all: false, ids: new Set<string>() }])));
    },
    /** 페이지를 넘기면 개별 선택은 해제하고 전략 전체 선택과 제외 항목은 유지한다. */
    changePage: (id: string) => update(id, (state) => (state.all ? state : { ...state, all: false, ids: new Set() })),
    toggleOne: (groupId: string, id: string, checked?: boolean | "indeterminate") => update(groupId, (state) => {
      const ids = new Set(state.ids);
      if (checked === undefined) {
        if (ids.has(id)) ids.delete(id);
        else ids.add(id);
      } else if (state.all === (checked === true)) {
        ids.delete(id);
      } else {
        ids.add(id);
      }
      return { ...state, ids };
    }),
    toggleAll: (id: string, checked: boolean | "indeterminate") =>
      update(id, (state) => ({ ...state, all: checked === true, ids: new Set() })),
  };
}
