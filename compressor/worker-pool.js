"use strict";

const os = require("os");
const path = require("path");
const { Worker } = require("worker_threads");

function defaultPoolSize() {
  const cores = Math.max(1, Number(os.cpus()?.length || 1));
  return Math.min(12, Math.max(4, cores - 1));
}

function resolvePoolSize(poolSizeCap) {
  const hardwarePoolSize = defaultPoolSize();
  const cap = Number(poolSizeCap);
  if (!Number.isFinite(cap) || cap <= 0) {
    return hardwarePoolSize;
  }
  return Math.max(1, Math.min(hardwarePoolSize, Math.floor(cap)));
}

class PersistentWorkerPool {
  constructor() {
    this.initialized = false;
    this.destroyed = false;
    this.workerScriptPath = null;
    this.poolSize = 0;
    this.nextTaskId = 1;
    this.queue = [];
    this.workers = [];
  }

  async initialize(config = {}) {
    if (this.destroyed) {
      throw new Error("worker-pool-destroyed");
    }
    if (this.initialized) return;

    this.workerScriptPath = config.workerScriptPath || path.join(__dirname, "image-worker.js");
    this.poolSize = resolvePoolSize(config.poolSize);

    for (let i = 0; i < this.poolSize; i += 1) {
      this.workers.push(this.#spawnWorker());
    }

    this.initialized = true;
  }

  async ensureInitialized() {
    if (this.initialized) return;
    await this.initialize();
  }

  #spawnWorker() {
    const worker = new Worker(this.workerScriptPath);
    const state = {
      worker,
      busy: false,
      activeTask: null,
    };

    worker.on("message", (message) => {
      const task = state.activeTask;
      this.#clearTaskTimer(task);
      state.activeTask = null;
      state.busy = false;

      if (task) {
        if (message?.success) {
          task.resolve(message.result);
        } else {
          const error = new Error(message?.error || "worker-task-failed");
          this.#retryOrRejectTask(task, error);
        }
      }

      this.#dispatch();
    });

    worker.on("error", (error) => {
      const task = state.activeTask;
      this.#clearTaskTimer(task);
      state.activeTask = null;
      state.busy = false;

      if (task) {
        this.#retryOrRejectTask(task, error);
      }

      if (!this.destroyed) {
        this.#replaceWorker(state);
      }
    });

    worker.on("exit", (code) => {
      if (this.destroyed) return;
      if (code === 0) return;

      const task = state.activeTask;
      this.#clearTaskTimer(task);
      state.activeTask = null;
      state.busy = false;

      if (task) {
        this.#retryOrRejectTask(task, new Error(`worker-exit:${code}`));
      }

      this.#replaceWorker(state);
    });

    return state;
  }

  #clearTaskTimer(task) {
    if (!task || !task.timeoutHandle) return;
    clearTimeout(task.timeoutHandle);
    task.timeoutHandle = null;
  }

  #replaceWorker(oldState) {
    const idx = this.workers.indexOf(oldState);
    if (idx < 0) return;

    try {
      oldState.worker.terminate();
    } catch (error) {
      // Ignore termination race.
    }

    const replacement = this.#spawnWorker();
    this.workers[idx] = replacement;
    this.#dispatch();
  }

  #retryOrRejectTask(task, error) {
    const retriesLeft = Number(task.retriesLeft) || 0;
    const isDataCloneError =
      error?.name === "DataCloneError" ||
      String(error?.message || "").includes("DataCloneError");
    const hasTransferList =
      Array.isArray(task?.transferList) && task.transferList.length > 0;

    // Transfer-list tasks cannot be safely retried because ownership moves
    // on first successful postMessage; DataCloneError also should not retry.
    if (retriesLeft > 0 && !this.destroyed && !hasTransferList && !isDataCloneError) {
      this.queue.unshift({
        ...task,
        retriesLeft: retriesLeft - 1,
      });
      return;
    }
    task.reject(error);
  }

  async dispatch(taskType, payload = {}, transferList = [], retries = 1, timeoutMs = 0) {
    if (this.destroyed) {
      throw new Error("worker-pool-destroyed");
    }
    await this.ensureInitialized();

    return new Promise((resolve, reject) => {
      const task = {
        id: this.nextTaskId++,
        taskType,
        payload,
        transferList,
        resolve,
        reject,
        retriesLeft: Math.max(0, Number(retries) || 0),
        timeoutMs: Math.max(0, Number(timeoutMs) || 0),
        timeoutHandle: null,
      };

      this.queue.push(task);
      this.#dispatch();
    });
  }

  #dispatch() {
    if (this.destroyed || !this.initialized) return;

    for (const state of this.workers) {
      if (state.busy) continue;

      const task = this.queue.shift();
      if (!task) return;

      state.busy = true;
      state.activeTask = task;
      if (task.timeoutMs > 0) {
        task.timeoutHandle = setTimeout(() => {
          if (state.activeTask !== task) return;
          this.#clearTaskTimer(task);
          state.activeTask = null;
          state.busy = false;
          this.#retryOrRejectTask(task, new Error(`worker-task-timeout:${task.timeoutMs}`));
          this.#replaceWorker(state);
          this.#dispatch();
        }, task.timeoutMs);
      }
      try {
        state.worker.postMessage(
          {
            taskId: task.id,
            taskType: task.taskType,
            payload: task.payload,
          },
          task.transferList || []
        );
      } catch (error) {
        this.#clearTaskTimer(task);
        state.activeTask = null;
        state.busy = false;
        this.#retryOrRejectTask(task, error);
        this.#dispatch();
      }
    }
  }

  async destroy() {
    if (this.destroyed) return;
    this.destroyed = true;

    const pending = this.queue.splice(0);
    for (const task of pending) {
      task.reject(new Error("worker-pool-destroyed"));
    }

    for (const state of this.workers) {
      if (state.activeTask) {
        this.#clearTaskTimer(state.activeTask);
        state.activeTask.reject(new Error("worker-pool-destroyed"));
        state.activeTask = null;
      }
    }

    await Promise.all(
      this.workers.map(async (state) => {
        try {
          await state.worker.terminate();
        } catch (error) {
          // Ignore errors on shutdown.
        }
      })
    );

    this.workers = [];
    this.initialized = false;
  }

  getSize() {
    return this.poolSize || 0;
  }
}

const workerPool = new PersistentWorkerPool();

module.exports = {
  workerPool,
  defaultPoolSize,
};
