import { definePrismaConfig } from "prisma/config";
import {
  defineConfig as ormConfig,
  prisma7Schema,
  postgres17,
  postgresDriver,
} from "@prisma/orm-postgres/config";

export default definePrismaConfig({
  orm: ormConfig({
    contract: prisma7Schema("prisma/schema.prisma", {
      requiredCapabilities: [...postgres17, ...postgresDriver],
    }),
    output: "src/prisma",
    migrations: { dir: "migrations" },
  }),
});
