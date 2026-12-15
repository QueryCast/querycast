import { describeRepositoryContract } from "../persistence/repositoryContract";
import { createMemoryRepositories } from "./memoryRepositories";

describeRepositoryContract("in-memory repositories", createMemoryRepositories);
