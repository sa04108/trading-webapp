import { useState } from "react";

export type StrategySelectionRequest =
  | { ids: string[] }
  | { all: true; strategyId: string; excludeIds: string[] };

export const MIN_COMPARE_COUNT = 1;
export const MAX_COMPARE_COUNT = 5;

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
  // 개별 선택은 페이지를 이동해도 유지되므로 현재 페이지 항목으로 잘라내지 않는다.
  const selectedIds = state.all ? [] : [...state.ids];
  const count = state.all ? selectionCount : selectedIds.length;
  const checked =
    deletableTotal > 0 && count === deletableTotal
      ? true
      : count > 0
        ? ("indeterminate" as const)
        : false;
  let compareIds: string[] | null = null;
  if (count >= MIN_COMPARE_COUNT && count <= MAX_COMPARE_COUNT) {
    if (!state.all) {
      compareIds = selectedIds;
    } else {
      // 전체 선택 상태에서 모든 대상이 현재 페이지에 로드된 경우에만 비교 ID를 확정한다.
      const visibleSelected = pageDeletableIds.filter((id) => !state.ids.has(id));
      if (visibleSelected.length === count) {
        compareIds = visibleSelected;
      }
    }
  }
  const isSelected = (id: string) => state.all !== state.ids.has(id);
  const pageSelectedCount = pageDeletableIds.filter(isSelected).length;
  const pageChecked =
    pageDeletableIds.length > 0 && pageSelectedCount === pageDeletableIds.length
      ? true
      : pageSelectedCount > 0
        ? ("indeterminate" as const)
        : false;
  return {
    editing: state.editing,
    all: state.all,
    count,
    checked,
    pageChecked,
    compareIds,
    canCompare: compareIds !== null,
    isSelected,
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
    /** 페이지를 앞뒤로 이동해도 편집 중인 체크 기록을 유지한다. */
    changePage: (_id: string) => {},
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
    /** 해당 전략의 현재 페이지에 표시된 선택 가능 항목만 일괄 선택·해제한다(다른 페이지 선택은 유지). */
    togglePage: (
      groupId: string,
      pageIds: readonly string[],
      checked: boolean | "indeterminate",
    ) =>
      update(groupId, (state) => {
        const ids = new Set(state.ids);
        const select = checked === true;
        for (const id of pageIds) {
          if (state.all === select) ids.delete(id);
          else ids.add(id);
        }
        return { ...state, ids };
      }),
  };
}
