// Reemplazan al error de Drizzle, cuyo mensaje y `params` llevan datos personales y Next los
// escribiría en el log. Sin `cause` a propósito.
export class DatabaseUnavailableError extends Error {
  constructor() {
    super("Base de datos no disponible.");
    this.name = "DatabaseUnavailableError";
  }
}

export class DatabaseQueryError extends Error {
  constructor() {
    super("La consulta a la base falló.");
    this.name = "DatabaseQueryError";
  }
}
