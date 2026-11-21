using System.Threading.Tasks;
using Lighthouse.Api.Models;
using Lighthouse.Api.Services;

namespace Lighthouse.Api.Handlers
{
    public interface IRequestHandler<TRequest, TResponse>
    {
        Task<TResponse> HandleAsync(TRequest request);
    }

    public class ChartHandler : IRequestHandler<ChartQuery, ChartResult>
    {
        private readonly IChartService _charts;

        public ChartHandler(IChartService charts)
        {
            _charts = charts;
        }

        public async Task<ChartResult> HandleAsync(ChartQuery request)
        {
            return await _charts.Search(request);
        }
    }

    public class BuoyHandler : IRequestHandler<BuoyQuery, ChartResult>
    {
        public Task<ChartResult> HandleAsync(BuoyQuery request)
        {
            return Task.FromResult(new ChartResult());
        }
    }
}
