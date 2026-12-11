import { useEffect, useRef } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { postJson } from "@/lib/api-client";
import { NewBacktestWizard } from "./new-backtest-wizard";

export function NewBacktestEntry() {
  const { search } = useLocation();
  const params = new URLSearchParams(search);
  const wizardId = params.get("wizard");
  if (wizardId) {
    return <NewBacktestWizard />;
  }
  return <NewBacktestBootstrap sourceJobId={params.get("from") || null} />;
}

function NewBacktestBootstrap({ sourceJobId }: { sourceJobId: string | null }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const started = useRef(false);
  const create = useMutation({
    mutationFn: () =>
      postJson<{ wizard: { id: string } }>(
        "/backtests/wizards",
        sourceJobId === null ? {} : { sourceJobId },
      ),
    onSuccess: ({ wizard }) => {
      void queryClient.invalidateQueries({ queryKey: ["jobs"] });
      const query = new URLSearchParams({ wizard: wizard.id });
      void navigate({ pathname: "/backtests/new", search: `?${query}` }, { replace: true });
    },
  });
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    create.mutate();
  }, [create]);
  if (create.isError) {
    return (
      <Alert variant="destructive" role="alert">
        <AlertDescription>
          백테스트 작성 세션을 시작하지 못했습니다.{" "}
          <Button variant="outline" onClick={() => create.mutate()}>
            다시 시도
          </Button>
        </AlertDescription>
      </Alert>
    );
  }
  return <Skeleton className="mx-auto h-64 w-full max-w-2xl" />;
}
