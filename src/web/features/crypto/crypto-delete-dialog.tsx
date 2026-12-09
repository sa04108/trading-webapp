import { useMutation, useQueryClient } from "@tanstack/react-query";
import { postJson } from "@/lib/api-client";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

/** 선택한 코인 단기 백테스트 기록을 확인 후 원자적으로 삭제한다. */
export function CryptoDeleteDialog({
  ids,
  onClose,
  onDeleted,
}: {
  ids: string[];
  onClose: () => void;
  onDeleted: () => void;
}) {
  const client = useQueryClient();
  const remove = useMutation({
    mutationFn: () => postJson<void>("/crypto/history/delete", { ids }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["crypto", "backtests"] });
      void client.invalidateQueries({ queryKey: ["crypto", "backtest"] });
      void client.invalidateQueries({ queryKey: ["jobs"] });
      onDeleted();
    },
  });

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !remove.isPending) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>백테스트 삭제</DialogTitle>
          <DialogDescription>
            선택한 코인 단기 백테스트 기록이 삭제됩니다. 되돌릴 수 없습니다.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1 text-sm">
          <p>백테스트 결과 {ids.length}개</p>
        </div>
        {remove.isError ? (
          <p role="alert" className="text-sm text-destructive">
            {remove.error instanceof Error ? remove.error.message : "삭제에 실패했습니다."}
          </p>
        ) : null}
        <DialogFooter>
          <Button variant="outline" disabled={remove.isPending} onClick={onClose}>
            취소
          </Button>
          <Button
            variant="destructive"
            disabled={ids.length === 0 || remove.isPending}
            onClick={() => remove.mutate()}
          >
            삭제
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
