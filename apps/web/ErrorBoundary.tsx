import React, { Component } from "react";

export class ErrorBoundary extends Component<
  { children: React.ReactNode; onHome?: () => void },
  { err?: Error }
> {
  state: { err?: Error } = {};
  static getDerivedStateFromError(err: Error) {
    return { err };
  }
  render() {
    if (!this.state.err) return this.props.children;
    return (
      <section className="sheet pad err-boundary" role="alert">
        <h2>页面渲染出现异常</h2>
        <p>该模块未能正常显示，你的数据不会丢失。可以重试或返回社区首页。</p>
        <div className="actions">
          <button
            type="button"
            className="primary"
            onClick={() => this.setState({ err: undefined })}
          >
            重新渲染
          </button>
          {this.props.onHome && (
            <button
              type="button"
              onClick={() => {
                this.setState({ err: undefined });
                this.props.onHome?.();
              }}
            >
              返回社区首页
            </button>
          )}
        </div>
      </section>
    );
  }
}
