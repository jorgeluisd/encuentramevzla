"use client";

import { Button } from "@/components/ui/button";
import { Card, CardBody } from "@/components/ui/card";

// Se recarga la página entera: `reset()` no vuelve a pedir los datos al servidor.
export default function ErrorPage(): React.ReactElement {
  return (
    <Card className="border-warning/30 bg-warning/5">
      <CardBody className="space-y-3 py-10 text-center" role="alert">
        <h1 className="text-lg font-semibold text-text">No pudimos cargar esta página</h1>
        <p className="text-text-2">
          El sistema está ocupado en este momento. Espera un minuto e intenta de nuevo.
        </p>
        <Button onClick={() => window.location.reload()}>Intentar de nuevo</Button>
      </CardBody>
    </Card>
  );
}
