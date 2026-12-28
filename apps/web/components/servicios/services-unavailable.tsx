import { Card, CardBody } from "@/components/ui/card";

export function ServicesUnavailable(): React.ReactElement {
  return (
    <Card>
      <CardBody className="py-10 text-center text-text-2" role="status" aria-live="polite">
        No pudimos cargar los servicios. Intenta de nuevo en un minuto.
      </CardBody>
    </Card>
  );
}
