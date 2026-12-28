import { Button } from "@/components/ui/button";
import { Card, CardBody } from "@/components/ui/card";

export function ServicesUnavailable({ onRetry }: { onRetry?: () => void }): React.ReactElement {
  return (
    <Card>
      <CardBody className="space-y-3 py-10 text-center text-text-2" role="status" aria-live="polite">
        <p>No pudimos cargar los servicios. Intenta de nuevo en un minuto.</p>
        {onRetry ? <Button onClick={onRetry}>Intentar de nuevo</Button> : null}
      </CardBody>
    </Card>
  );
}
